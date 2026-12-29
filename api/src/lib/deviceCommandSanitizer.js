'use strict';

const BLOCKED_PAYLOAD_KEYS = new Set(['token', 'secret', 'password', 'authorization', 'cookie', 'apikey']);

function createCommandPayloadSanitizer({
  isPlainObject,
  cleanText,
  sanitizeSafeId,
  sanitizeLanUrl,
  sanitizeSpeechVoice,
  ALLOWED_SPEECH_PROVIDERS,
  ALLOWED_RELAY_MODES,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_CONTEXT_TIERS,
  ALLOWED_TOOL_POLICIES,
  ALLOWED_SPEED_PRESETS,
}) {
  return function sanitizeCommandPayload(action, rawPayload) {
    if (rawPayload === undefined || rawPayload === null) rawPayload = {};
    if (!isPlainObject(rawPayload)) return { ok: false, error: 'Command payload must be an object.' };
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
          return { ok: false, error: 'toolPolicy must be one of: safe_readonly, full_with_approval.' };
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
      const rawVol = out.volume;
      const isNumLike = typeof rawVol === 'number' || (typeof rawVol === 'string' && rawVol.trim() !== '');
      const vol = isNumLike ? Number(rawVol) : NaN;
      if (!Number.isFinite(vol) || vol < 0 || vol > 100) {
        return { ok: false, error: 'volume must be a number between 0 and 100.' };
      }
      out.volume = Math.round(vol);
    }
    if (action === 'set_relay_mode') {
      const mode = typeof out.mode === 'string' ? out.mode.toLowerCase() : '';
      if (!ALLOWED_RELAY_MODES.includes(mode)) {
        return { ok: false, error: 'mode must be one of: lan, cloud.' };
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
      for (const ch of ['red', 'green', 'blue']) {
        const raw = out[ch];
        const val = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
        if (!Number.isFinite(val) || val < 0 || val > 168) {
          return { ok: false, error: `${ch} must be a number between 0 and 168.` };
        }
        out[ch] = Math.round(val);
      }
    }
    return { ok: true, payload: out };
  };
}

module.exports = { createCommandPayloadSanitizer };
