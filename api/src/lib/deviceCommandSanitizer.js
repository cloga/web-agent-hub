'use strict';

const { MOBILE_ROBOT_COMMAND_ACTIONS, sanitizeMobileRobotCommand } = require('./deviceCapabilities');
const { CONNECTOR_COMMAND_ACTIONS, sanitizeConnectorCommandPayload } = require('./deviceConnectorSanitizer');
const { OWNER_VOICEPRINT_ACTIONS, sanitizeOwnerCommand, ownerSettings } = require('./deviceVoiceprintOwner');

function sanitizeVolume(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  if (value === 0) return typeof raw === 'number' || /^0+(?:\.0+)?$/.test(raw.trim()) ? 0 : null;
  return Math.round(value) || null;
}

function sanitizeVoiceprintMinScore(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0.35 && value <= 0.98 ? value : null;
}

const BLOCKED_PAYLOAD_KEYS = new Set(['token', 'secret', 'password', 'authorization', 'cookie', 'apikey']);
const ALLOWED_VOICEPRINT_ACTIONS = Object.freeze(['list', 'set_policy', 'set_min_score', 'delete', 'rename', 'merge', 'clear', ...OWNER_VOICEPRINT_ACTIONS]);
const ALLOWED_VOICEPRINT_POLICIES = Object.freeze(['off', 'tag', 'enrolled_only']);
const DIAGNOSTIC_SECTIONS = new Set(['summary', 'asr', 'e2e', 'logs', 'doa', 'hardware', 'voiceprints', 'audio', 'all']);

function validStreamResolution(value) {
  return typeof value === 'string' && /^\d{2,5}x\d{2,5}$/.test(value)
    && value.split('x').every(size => Number(size) >= 10 && Number(size) <= 4096);
}

function sanitizeCameraControl(action, raw) {
  if (action === 'privacy_mode') {
    if (Object.keys(raw).length !== 1 || typeof raw.enabled !== 'boolean') {
      return { ok: false, error: 'privacy_mode requires only a boolean enabled.' };
    }
    return { ok: true, payload: { enabled: raw.enabled } };
  }
  if (action === 'ptz_control') {
    if (Object.keys(raw).some(key => !['move', 'ptzSpeed', 'durationMs'].includes(key))
      || !['up', 'down', 'left', 'right', 'stop'].includes(raw.move)) {
      return { ok: false, error: 'ptz_control requires move (up, down, left, right, or stop).' };
    }
    if (raw.move === 'stop') {
      if (Object.keys(raw).length !== 1) return { ok: false, error: 'ptz_control stop takes no speed or durationMs.' };
      return { ok: true, payload: { move: 'stop' } };
    }
    const out = { move: raw.move, ptzSpeed: 0.5, durationMs: 400 };
    if ('ptzSpeed' in raw) {
      if (typeof raw.ptzSpeed !== 'number' || !Number.isFinite(raw.ptzSpeed) || raw.ptzSpeed < 0.1 || raw.ptzSpeed > 1) {
        return { ok: false, error: 'ptzSpeed must be a finite number from 0.1 to 1.' };
      }
      out.ptzSpeed = Math.round(raw.ptzSpeed * 100) / 100;
    }
    if ('durationMs' in raw) {
      if (!Number.isInteger(raw.durationMs) || raw.durationMs < 100 || raw.durationMs > 2000) {
        return { ok: false, error: 'durationMs must be an integer from 100 to 2000.' };
      }
      out.durationMs = raw.durationMs;
    }
    return { ok: true, payload: out };
  }
  if (Object.keys(raw).some(key => !['action', 'fps', 'resolution'].includes(key))
    || !['start', 'stop', 'status'].includes(raw.action)) {
    return { ok: false, error: 'Expected stream_control start, stop or status with optional fps and resolution.' };
  }
  if ('fps' in raw && (!Number.isInteger(raw.fps) || raw.fps < 1 || raw.fps > 15)) {
    return { ok: false, error: 'fps must be an integer from 1 to 15.' };
  }
  if ('resolution' in raw && !validStreamResolution(raw.resolution)) {
    return { ok: false, error: 'Invalid stream resolution. Each dimension must be 10-4096.' };
  }
  return { ok: true, payload: { ...raw } };
}

function sanitizeDiagnosticsCommand(raw, sanitizeDeviceId) {
  const payload = {};
  if (raw.sections !== undefined) {
    const sections = raw.sections === 'all' ? ['all'] : raw.sections;
    if (!Array.isArray(sections) || !sections.length || sections.some((key) => !DIAGNOSTIC_SECTIONS.has(key))) {
      return { ok: false, error: 'Invalid diagnostics sections.' };
    }
    payload.sections = [...new Set(sections)];
  }
  for (const [key, max] of [['logLimit', 60], ['asrLimit', 30]]) {
    if (raw[key] === undefined) continue;
    const limit = typeof raw[key] === 'string' && raw[key].trim() ? Number(raw[key]) : raw[key];
    if (!Number.isInteger(limit) || limit < 1 || limit > max) return { ok: false, error: `${key} must be 1-${max}.` };
    payload[key] = limit;
  }
  if (raw.relayId !== undefined && raw.relayId !== '') {
    payload.relayId = sanitizeDeviceId(raw.relayId);
    if (!payload.relayId) return { ok: false, error: 'Invalid relayId.' };
  }
  return { ok: true, payload };
}

function sanitizeVoiceprintSettings(raw) {
  const policy = String(raw.voiceprintGatePolicy || '').trim().toLowerCase();
  const minScore = sanitizeVoiceprintMinScore(raw.voiceprintMinScore);
  const owner = ownerSettings(raw);
  return {
    ...owner,
    ...(typeof raw.voiceprintAutoDevIntakeHandoff === 'boolean'
      ? { voiceprintAutoDevIntakeHandoff: Boolean(owner.ownerProfileId && raw.voiceprintAutoDevIntakeHandoff) } : {}),
    ...(ALLOWED_VOICEPRINT_POLICIES.includes(policy) ? { voiceprintGatePolicy: policy } : {}),
    ...(minScore !== null ? { voiceprintMinScore: minScore } : {}),
  };
}

// Only non-privileged preferences may follow a sibling relay. Never copy a grant or owner consent.
function relayPreferences(config) {
  if (!config) return null;
  const {
    speechProvider, asrProvider, ttsProvider, speechVoice, speechSpeed, speechPitch,
    volume, relayMode, preferredRelayHostId, voiceprintGatePolicy, voiceprintMinScore,
  } = config;
  return {
    speechProvider, asrProvider, ttsProvider, speechVoice, speechSpeed, speechPitch,
    volume, relayMode, preferredRelayHostId, voiceprintGatePolicy, voiceprintMinScore,
  };
}

function createCommandPayloadSanitizer({
  isPlainObject,
  cleanText,
  sanitizeSafeId,
  sanitizeDeviceId = sanitizeSafeId,
  sanitizeLanUrl,
  sanitizeSpeechVoice,
  ALLOWED_SPEECH_PROVIDERS,
  ALLOWED_RELAY_MODES,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_CONTEXT_TIERS,
  ALLOWED_TOOL_POLICIES,
  ALLOWED_SPEED_PRESETS,
}) {
  return function sanitizeCommandPayload(action, rawPayload, kind = '') {
    if (rawPayload === undefined || rawPayload === null) rawPayload = {};
    if (!isPlainObject(rawPayload)) return { ok: false, error: 'Command payload must be an object.' };
    if (action === 'stream_control' || action === 'privacy_mode' || action === 'ptz_control') return sanitizeCameraControl(action, rawPayload);
    if (action === 'get_diagnostics') return sanitizeDiagnosticsCommand(rawPayload, sanitizeDeviceId);
    if (CONNECTOR_COMMAND_ACTIONS.has(action)) return sanitizeConnectorCommandPayload(action, {}, rawPayload);
    if (MOBILE_ROBOT_COMMAND_ACTIONS.includes(action)) return sanitizeMobileRobotCommand(action, {}, rawPayload);
    const out = {};
    for (const [key, val] of Object.entries(rawPayload)) {
      if (Object.keys(out).length >= 16) break;
      if (BLOCKED_PAYLOAD_KEYS.has(key.toLowerCase())) continue;
      if (key === 'sessionId' || key === 'gameId' || key === 'hostId') {
        if (action === 'bind_compute' && (val === '' || val === null)) {
          out[key] = '';
        } else {
          const id = sanitizeSafeId(val);
          if (!id) return { ok: false, error: `Invalid ${key}.` };
          out[key] = id;
        }
      } else if (key === 'text') {
        const text = typeof val === 'string' ? val.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim() : '';
        if (!text || text.length > 600) return { ok: false, error: 'text must be 1-600 characters.' };
        out.text = text;
      } else if (key === 'url') {
        const url = sanitizeLanUrl(val);
        if (!url) return { ok: false, error: 'Invalid url.' };
        out.url = url;
      } else if (typeof val === 'string') out[key] = cleanText(val, 120);
      else if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) out[key] = val;
    }
    if (action === 'bind_session' && !out.sessionId) return { ok: false, error: 'bind_session requires sessionId.' };
    if (action === 'bind_compute') {
      if (!out.hostId && !out.sessionId) return { ok: false, error: 'bind_compute requires hostId or sessionId.' };
      if (out.adaptiveModelEscalation !== undefined && !['off', 'auto'].includes(out.adaptiveModelEscalation)) {
        return { ok: false, error: 'adaptiveModelEscalation must be auto or off.' };
      }
      if (out.reasoningEffort !== undefined) {
        const effort = String(out.reasoningEffort).toLowerCase();
        if (!ALLOWED_REASONING_EFFORTS.includes(effort)) {
          return { ok: false, error: 'reasoningEffort must be one of: none, low, medium, high, xhigh, max.' };
        }
        out.reasoningEffort = effort;
      }
      if (out.contextTier !== undefined) {
        const tier = String(out.contextTier).toLowerCase();
        if (!ALLOWED_CONTEXT_TIERS.includes(tier)) {
          return { ok: false, error: 'contextTier must be one of: default, long_context.' };
        }
        out.contextTier = tier;
      }
      if (out.toolPolicy !== undefined) {
        const policy = String(out.toolPolicy).toLowerCase();
        if (!ALLOWED_TOOL_POLICIES.includes(policy)) {
          return { ok: false, error: 'toolPolicy is locked to safe_readonly.' };
        }
        out.toolPolicy = policy;
      }
      if (out.speedPreset !== undefined) {
        const preset = String(out.speedPreset).trim().toLowerCase();
        if (!ALLOWED_SPEED_PRESETS.includes(preset)) {
          return { ok: false, error: 'speedPreset must be one of: fast, balanced, deep.' };
        }
        out.speedPreset = preset;
      }
    }
    if (action === 'bind_werewolf' && !out.gameId) return { ok: false, error: 'bind_werewolf requires gameId.' };
    if (action === 'speak' && !out.text) return { ok: false, error: 'speak requires text.' };
    if (action === 'set_speech_provider') {
      const hasLegacy = out.provider !== undefined && out.provider !== '';
      const hasAsr = out.asrProvider !== undefined && out.asrProvider !== '';
      const hasTts = out.ttsProvider !== undefined && out.ttsProvider !== '';
      const hasSpeed = out.speed !== undefined;
      const hasPitch = out.pitch !== undefined;
      if (!hasLegacy && !hasAsr && !hasTts && !hasSpeed && !hasPitch) {
        return { ok: false, error: 'provider, asrProvider, or ttsProvider must be one of: auto, azure, volcengine (or provide speed/pitch).' };
      }
      if (hasLegacy) {
        const provider = typeof out.provider === 'string' ? out.provider.toLowerCase() : '';
        if (!ALLOWED_SPEECH_PROVIDERS.includes(provider)) {
          return { ok: false, error: 'provider must be one of: auto, azure, volcengine.' };
        }
        out.provider = provider;
      }
      if (hasAsr) {
        const asrProvider = typeof out.asrProvider === 'string' ? out.asrProvider.toLowerCase() : '';
        if (!ALLOWED_SPEECH_PROVIDERS.includes(asrProvider)) {
          return { ok: false, error: 'asrProvider must be one of: auto, azure, volcengine.' };
        }
        out.asrProvider = asrProvider;
      }
      if (hasTts) {
        const ttsProvider = typeof out.ttsProvider === 'string' ? out.ttsProvider.toLowerCase() : '';
        if (!ALLOWED_SPEECH_PROVIDERS.includes(ttsProvider)) {
          return { ok: false, error: 'ttsProvider must be one of: auto, azure, volcengine.' };
        }
        out.ttsProvider = ttsProvider;
      }
      if (out.voice !== undefined) {
        const voice = String(out.voice || '').trim();
        if (voice && !sanitizeSpeechVoice(voice)) {
          return { ok: false, error: 'Invalid voice.' };
        }
        out.voice = voice ? sanitizeSpeechVoice(voice) : '';
      }
      if (hasSpeed) {
        const rawSpeed = out.speed;
        const isNumLike = typeof rawSpeed === 'number' || (typeof rawSpeed === 'string' && rawSpeed.trim() !== '');
        const spd = isNumLike ? Number(rawSpeed) : NaN;
        if (!Number.isFinite(spd) || spd < 0.5 || spd > 2.0) {
          return { ok: false, error: 'speed must be a number between 0.5 and 2.0.' };
        }
        out.speed = Math.round(spd * 100) / 100;
      }
      if (hasPitch) {
        const rawPitch = out.pitch;
        const isNumLike = typeof rawPitch === 'number' || (typeof rawPitch === 'string' && rawPitch.trim() !== '');
        const pt = isNumLike ? Number(rawPitch) : NaN;
        if (!Number.isFinite(pt) || pt < -12 || pt > 12) {
          return { ok: false, error: 'pitch must be an integer between -12 and 12.' };
        }
        out.pitch = Math.round(pt);
      }
    }
    if (action === 'set_volume') {
      const vol = sanitizeVolume(out.volume);
      if (vol === null) {
        return { ok: false, error: 'volume must be 0 (mute) or a percentage that rounds to 1–100.' };
      }
      out.volume = vol;
    }
    if (action === 'set_relay_mode') {
      const mode = typeof out.mode === 'string' ? out.mode.toLowerCase() : '';
      if (!ALLOWED_RELAY_MODES.includes(mode)) {
        return { ok: false, error: 'mode must be one of: auto, lan, cloud.' };
      }
      out.mode = mode;
      if (out.relayHostId !== undefined) {
        const rawRelayHost = String(out.relayHostId || '').trim();
        if (rawRelayHost) {
          const cleanRelayHost = sanitizeSafeId(rawRelayHost);
          if (!cleanRelayHost) return { ok: false, error: 'Invalid relayHostId.' };
          out.relayHostId = cleanRelayHost;
        } else {
          out.relayHostId = '';
        }
      }
    }
    if (action === 'move_head') {
      const parseOptNum = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);
      const yaw = out.yaw !== undefined ? parseOptNum(out.yaw) : NaN;
      const pitch = out.pitch !== undefined ? parseOptNum(out.pitch) : NaN;
      const hasYaw = out.yaw !== undefined;
      const hasPitch = out.pitch !== undefined;
      if (!hasYaw && !hasPitch) return { ok: false, error: 'move_head requires yaw or pitch.' };
      if (hasYaw && (!Number.isFinite(yaw) || yaw < -128 || yaw > 128)) return { ok: false, error: 'yaw must be between -128 and 128.' };
      if (hasPitch && (!Number.isFinite(pitch) || pitch < 0 || pitch > 90)) return { ok: false, error: 'pitch must be between 0 and 90.' };
      if (hasYaw) out.yaw = Math.round(yaw);
      if (hasPitch) out.pitch = Math.round(pitch);
      if (out.speed !== undefined) {
        const speed = parseOptNum(out.speed);
        if (!Number.isFinite(speed) || speed < 100 || speed > 1000) return { ok: false, error: 'speed must be between 100 and 1000.' };
        out.speed = Math.round(speed);
      }
    }
    if (action === 'set_led') {
      if (kind === 'mobile_robot' && ['brightness', 'io4', 'io5'].some(key => Object.hasOwn(rawPayload, key))) {
        if (Object.entries(rawPayload).some(([key, value]) => !['brightness', 'io4', 'io5'].includes(key)
          || !Number.isInteger(value) || value < 0 || value > 255)) {
          return { ok: false, error: 'Rover brightness and IO PWM must be integers between 0 and 255, without RGB.' };
        }
        return { ok: true, payload: { ...rawPayload } };
      }
      for (const ch of ['red', 'green', 'blue']) {
        const raw = out[ch];
        const val = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
        if (!Number.isFinite(val) || val < 0 || val > 168) {
          return { ok: false, error: `${ch} must be a number between 0 and 168.` };
        }
        out[ch] = Math.round(val);
      }
    }
    if (action === 'manage_voiceprints') {
      const vpAction = typeof rawPayload.action === 'string' ? rawPayload.action.trim().toLowerCase() : '';
      if (!ALLOWED_VOICEPRINT_ACTIONS.includes(vpAction)) {
        return { ok: false, error: `manage_voiceprints action must be one of: ${ALLOWED_VOICEPRINT_ACTIONS.join(', ')}.` };
      }
      if (OWNER_VOICEPRINT_ACTIONS.includes(vpAction)) return sanitizeOwnerCommand(vpAction, rawPayload);
      out.action = vpAction;
      if (vpAction === 'set_policy') {
        const policy = typeof out.gatePolicy === 'string' ? out.gatePolicy.trim().toLowerCase() : '';
        if (!ALLOWED_VOICEPRINT_POLICIES.includes(policy)) {
          return { ok: false, error: 'gatePolicy must be one of: off, tag, enrolled_only.' };
        }
        out.gatePolicy = policy;
      } else if (vpAction === 'set_min_score') {
        const score = sanitizeVoiceprintMinScore(out.minScore);
        if (score === null) {
          return { ok: false, error: 'minScore must be a number between 0.35 and 0.98.' };
        }
        out.minScore = score;
      } else if (vpAction === 'delete') {
        const parseTarget = (raw, label) => {
          if (raw === undefined || raw === null) return { ok: true, value: '' };
          if (typeof raw !== 'string') return { ok: false, error: `${label} must be a non-empty string (<= 64 chars).` };
          const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
          if (cleaned.length > 64) return { ok: false, error: `${label} must be at most 64 characters.` };
          return { ok: true, value: cleaned };
        };
        const nameRes = parseTarget(rawPayload.name, 'name');
        if (!nameRes.ok) return nameRes;
        const idRes = parseTarget(rawPayload.id, 'id');
        if (!idRes.ok) return idRes;
        if (!nameRes.value && !idRes.value) {
          return { ok: false, error: 'delete requires a non-empty name or id (<= 64 chars).' };
        }
        if (nameRes.value) out.name = nameRes.value;
        else delete out.name;
        if (idRes.value) out.id = idRes.value;
        else delete out.id;
      } else if (vpAction === 'rename') {
        const parseTarget = (raw, label) => {
          if (raw === undefined || raw === null) return { ok: true, value: '' };
          if (typeof raw !== 'string') return { ok: false, error: `${label} must be a non-empty string (<= 64 chars).` };
          const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
          if (cleaned.length > 64) return { ok: false, error: `${label} must be at most 64 characters.` };
          return { ok: true, value: cleaned };
        };
        const nameRes = parseTarget(rawPayload.name, 'name');
        if (!nameRes.ok) return nameRes;
        const idRes = parseTarget(rawPayload.id, 'id');
        if (!idRes.ok) return idRes;
        if (!nameRes.value && !idRes.value) {
          return { ok: false, error: 'rename requires a non-empty name or id (<= 64 chars).' };
        }
        const rawNewName = rawPayload.newName ?? rawPayload.to;
        if (typeof rawNewName !== 'string') {
          return { ok: false, error: 'rename requires a non-empty newName (<= 32 chars).' };
        }
        const cleanNewName = rawNewName.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
        if (!cleanNewName || cleanNewName.length > 32) {
          return { ok: false, error: 'newName must be 1..32 characters.' };
        }
        if (nameRes.value) out.name = nameRes.value;
        else delete out.name;
        if (idRes.value) out.id = idRes.value;
        else delete out.id;
        out.newName = cleanNewName;
        delete out.to;
      } else if (vpAction === 'merge') {
        const parseMergeIdent = (raw, label, maxLen = 64) => {
          if (raw === undefined) return { ok: true, provided: false, value: '' };
          if (typeof raw !== 'string') return { ok: false, error: `${label} must be a non-empty string (<= ${maxLen} chars).` };
          if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: `${label} must not contain control characters or illegal whitespace.` };
          const cleaned = raw.trim();
          if (!cleaned || cleaned.length > maxLen) return { ok: false, error: `${label} must be 1..${maxLen} characters.` };
          return { ok: true, provided: true, value: cleaned };
        };
        const sourceKeys = ['source', 'sourceId', 'sourceName', 'from', 'name', 'id'];
        const targetKeys = ['target', 'targetId', 'targetName', 'to', 'into'];
        let sourceVal = '';
        for (const k of sourceKeys) {
          if (!Object.prototype.hasOwnProperty.call(rawPayload, k)) continue;
          const parsed = parseMergeIdent(rawPayload[k], k, 64);
          if (!parsed.ok) return parsed;
          if (parsed.provided && !sourceVal) sourceVal = parsed.value;
        }
        if (!sourceVal) {
          return { ok: false, error: 'merge requires a non-empty source (<= 64 chars).' };
        }
        let targetVal = '';
        for (const k of targetKeys) {
          if (!Object.prototype.hasOwnProperty.call(rawPayload, k)) continue;
          const parsed = parseMergeIdent(rawPayload[k], k, 64);
          if (!parsed.ok) return parsed;
          if (parsed.provided && !targetVal) targetVal = parsed.value;
        }
        let newNameVal = '';
        if (Object.prototype.hasOwnProperty.call(rawPayload, 'newName') && rawPayload.newName !== undefined) {
          const parsedNew = parseMergeIdent(rawPayload.newName, 'newName', 32);
          if (!parsedNew.ok) return parsedNew;
          newNameVal = parsedNew.value;
        }
        if (!targetVal && !newNameVal) {
          return { ok: false, error: 'merge requires a non-empty target (<= 64 chars).' };
        }
        const effectiveTarget = targetVal || newNameVal;
        const effectiveNewName = targetVal ? newNameVal : '';
        if (sourceVal.toLowerCase() === effectiveTarget.toLowerCase()) {
          return { ok: false, error: 'merge source and target must refer to different profiles.' };
        }
        for (const k of [...sourceKeys, ...targetKeys, 'newName']) delete out[k];
        out.source = sourceVal;
        out.target = effectiveTarget;
        if (effectiveNewName) out.newName = effectiveNewName;
      }
    }
    return { ok: true, payload: out };
  };
}

module.exports = { createCommandPayloadSanitizer, sanitizeVolume, sanitizeVoiceprintMinScore, sanitizeVoiceprintSettings, relayPreferences, validStreamResolution };
