import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALLOWED_SPEED_PRESETS, SPEED_PRESETS, normalizeSpeedPreset } from './speedPresets.mjs';
import { normalizeSpeechSpeed, normalizeSpeechPitch } from './speechErrors.mjs';

export const SESSION_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;
const RESERVED_ALIAS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidSessionId(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return SESSION_ID_PATTERN.test(trimmed);
}

function normalizeAliasKey(alias) {
  if (typeof alias !== 'string') return '';
  const trimmed = alias.trim().toLowerCase();
  if (!trimmed || trimmed.length > 64 || /[\r\n\t\0]/.test(trimmed) || RESERVED_ALIAS_KEYS.has(trimmed)) return '';
  return trimmed;
}

function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function loadStateFile(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createSessionRouter({ defaultSessionId = '', aliases = {}, stateFile = '' } = {}) {
  const normalizedDefault = isValidSessionId(defaultSessionId) ? defaultSessionId.trim() : '';
  const aliasMap = Object.create(null);

  if (aliases && typeof aliases === 'object') {
    for (const [k, v] of Object.entries(aliases)) {
      const key = normalizeAliasKey(k);
      if (key && isValidSessionId(v)) {
        aliasMap[key] = v.trim();
      }
    }
  }

  let activeSessionId = normalizedDefault;
  let updatedAt = activeSessionId ? new Date().toISOString() : '';
  let computeBinding = { hostId: '', sessionId: normalizedDefault, model: '', reasoningEffort: '', contextTier: '', toolPolicy: 'safe_readonly', speedPreset: '' };

  function normalizeComputeBinding(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const hostId = isValidSessionId(raw.hostId) ? raw.hostId.trim() : '';
    const sessionId = isValidSessionId(raw.sessionId) ? raw.sessionId.trim() : '';
    const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : '';
    const effort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim().toLowerCase() : '';
    const reasoningEffort = ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : '';
    const tier = typeof raw.contextTier === 'string' ? raw.contextTier.trim().toLowerCase() : '';
    const contextTier = ['default', 'long_context'].includes(tier) ? tier : '';
    const rawPolicy = typeof raw.toolPolicy === 'string' ? raw.toolPolicy.trim().toLowerCase() : '';
    const toolPolicy = rawPolicy === 'full_with_approval' ? 'full_with_approval' : 'safe_readonly';
    const speedPreset = normalizeSpeedPreset(raw.speedPreset);
    const deepModel = typeof raw.deepModel === 'string' ? raw.deepModel.trim().slice(0, 120) : '';
    return {
      hostId,
      sessionId,
      model,
      reasoningEffort,
      contextTier,
      toolPolicy,
      speedPreset,
      ...(deepModel ? { deepModel } : {}),
    };
  }

  let speechConfig = null;
  let speakerVolume = null;

  function normalizeVolume(raw) {
    if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function normalizeSpeechConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const cleanProv = (v) => (typeof v === 'string' ? v.trim().toLowerCase().slice(0, 40) : '');
    const provider = cleanProv(raw.provider);
    const asrProvider = cleanProv(raw.asrProvider);
    const ttsProvider = cleanProv(raw.ttsProvider);
    const hasVoice = typeof raw.voice === 'string';
    const voice = hasVoice ? raw.voice.trim().slice(0, 120) : '';
    const speed = normalizeSpeechSpeed(raw.speed);
    const pitch = normalizeSpeechPitch(raw.pitch);
    if (!provider && !asrProvider && !ttsProvider && !hasVoice && speed === null && pitch === null) return null;
    return {
      provider, asrProvider, ttsProvider,
      ...(hasVoice ? { voice } : {}),
      ...(speed !== null ? { speed } : {}),
      ...(pitch !== null ? { pitch } : {}),
    };
  }

  const persisted = loadStateFile(stateFile);
  if (persisted) {
    if (persisted.aliases && typeof persisted.aliases === 'object') {
      for (const [k, v] of Object.entries(persisted.aliases)) {
        const key = normalizeAliasKey(k);
        if (key && isValidSessionId(v)) {
          aliasMap[key] = v.trim();
        }
      }
    }
    if (isValidSessionId(persisted.activeSessionId)) {
      activeSessionId = persisted.activeSessionId.trim();
      updatedAt = typeof persisted.updatedAt === 'string' && persisted.updatedAt
        ? persisted.updatedAt
        : new Date().toISOString();
    }
    const persistedBinding = normalizeComputeBinding(persisted.computeBinding);
    if (persistedBinding) computeBinding = persistedBinding;
    const persistedSpeech = normalizeSpeechConfig(persisted.speechConfig);
    if (persistedSpeech) speechConfig = persistedSpeech;
    const persistedVol = normalizeVolume(persisted.volume);
    if (persistedVol !== null) speakerVolume = persistedVol;
  }

  function findAliasForSession(sessionId) {
    if (!sessionId) return '';
    for (const [key, val] of Object.entries(aliasMap)) {
      if (val === sessionId) return key;
    }
    if (normalizedDefault && sessionId === normalizedDefault) return 'default';
    return '';
  }

  function lookupAlias(rawInput) {
    const key = normalizeAliasKey(rawInput);
    if (!key) return null;
    if (Object.prototype.hasOwnProperty.call(aliasMap, key)) {
      return { alias: key, sessionId: aliasMap[key] };
    }
    if (key === 'default' && normalizedDefault) {
      return { alias: 'default', sessionId: normalizedDefault };
    }
    return null;
  }

  function persist() {
    if (!stateFile) return;
    writeJsonAtomic(stateFile, {
      activeSessionId,
      computeBinding,
      ...(speechConfig ? { speechConfig } : {}),
      ...(speakerVolume !== null ? { volume: speakerVolume } : {}),
      aliases: { ...aliasMap },
      updatedAt,
    });
  }

  function getVolume() {
    return speakerVolume;
  }

  function setVolume(raw) {
    const normalized = normalizeVolume(raw);
    if (normalized === null) return { ok: false, error: 'volume must be a number between 0 and 100.' };
    speakerVolume = normalized;
    updatedAt = new Date().toISOString();
    persist();
    return { ok: true, volume: speakerVolume, updatedAt };
  }

  function getSpeechConfig() {
    return speechConfig ? { ...speechConfig } : null;
  }

  function setSpeechConfig(raw = {}) {
    const normalized = normalizeSpeechConfig(raw);
    if (!normalized) return { ok: false, error: 'speechConfig requires provider, asrProvider, ttsProvider, or voice.' };
    speechConfig = { ...normalized };
    updatedAt = new Date().toISOString();
    persist();
    return { ok: true, speechConfig: getSpeechConfig(), updatedAt };
  }

  function getComputeBinding() {
    return { ...computeBinding, sessionId: activeSessionId || computeBinding.sessionId || '' };
  }

  function getSpeedPreset() {
    return computeBinding.speedPreset || '';
  }

  function setSpeedPreset(rawPreset) {
    if (typeof rawPreset !== 'string') {
      return { ok: false, error: `Invalid speedPreset: "${String(rawPreset ?? '')}". Expected one of: fast, balanced, deep, or empty.` };
    }
    const norm = rawPreset.trim().toLowerCase();
    if (!ALLOWED_SPEED_PRESETS.includes(norm)) {
      return { ok: false, error: `Invalid speedPreset: "${rawPreset}". Expected one of: fast, balanced, deep, or empty.` };
    }
    const preset = norm ? SPEED_PRESETS[norm] : null;
    computeBinding = {
      ...computeBinding,
      speedPreset: norm,
      ...(preset ? { reasoningEffort: preset.reasoningEffort } : {}),
    };
    updatedAt = new Date().toISOString();
    persist();
    return {
      ok: true,
      speedPreset: norm,
      label: preset ? preset.label : '',
      computeBinding: getComputeBinding(),
    };
  }

  function bindCompute(raw = {}) {
    const normalized = normalizeComputeBinding(raw);
    if (!normalized || (!normalized.hostId && !normalized.sessionId)) {
      return { ok: false, error: 'bindCompute requires hostId or sessionId.' };
    }
    computeBinding = { ...normalized };
    if (normalized.sessionId) {
      activeSessionId = normalized.sessionId;
    } else if (raw && Object.prototype.hasOwnProperty.call(raw, 'sessionId') && !raw.sessionId) {
      activeSessionId = '';
    }
    updatedAt = new Date().toISOString();
    persist();
    return { ok: true, computeBinding: getComputeBinding(), sessionId: activeSessionId, updatedAt };
  }

  function getActiveSession() {
    return {
      sessionId: activeSessionId,
      alias: findAliasForSession(activeSessionId),
      ...(computeBinding.hostId && computeBinding.sessionId ? { computeBindingSessionId: computeBinding.sessionId } : {}),
      updatedAt,
      aliases: { ...aliasMap },
    };
  }

  function setAlias(alias, sessionId) {
    const key = normalizeAliasKey(alias);
    if (!key) {
      return { ok: false, error: 'Alias must be a non-empty string up to 64 characters.' };
    }
    if (!isValidSessionId(sessionId)) {
      return { ok: false, error: `Invalid sessionId: "${String(sessionId || '')}". Must match ${SESSION_ID_PATTERN}.` };
    }
    const cleanId = sessionId.trim();
    aliasMap[key] = cleanId;
    persist();
    return { ok: true, alias: key, sessionId: cleanId };
  }

  function bindSession(sessionIdOrAlias, { alias = '', reason = 'manual' } = {}) {
    if (typeof sessionIdOrAlias !== 'string' || !sessionIdOrAlias.trim()) {
      return { ok: false, error: 'sessionIdOrAlias must be a non-empty string.' };
    }
    const trimmed = sessionIdOrAlias.trim();
    const matched = lookupAlias(trimmed);
    let resolvedId = '';
    let resolvedAlias = '';

    if (matched) {
      resolvedId = matched.sessionId;
      resolvedAlias = matched.alias;
    } else if (isValidSessionId(trimmed)) {
      resolvedId = trimmed;
    } else {
      return { ok: false, error: `Invalid sessionId or unknown alias: "${trimmed}".` };
    }

    if (alias) {
      const aliasKey = normalizeAliasKey(alias);
      if (!aliasKey) {
        return { ok: false, error: 'Alias must be a non-empty string up to 64 characters.' };
      }
      aliasMap[aliasKey] = resolvedId;
      resolvedAlias = aliasKey;
    } else if (!resolvedAlias) {
      resolvedAlias = findAliasForSession(resolvedId);
    }

    const previousSessionId = activeSessionId;
    activeSessionId = resolvedId;
    const syncsComputeBinding = ['auto_direct_phase', 'voice_rollover', 'phase_follow', 'voice_new_session', 'compute_auto'].includes(reason);
    if (syncsComputeBinding && computeBinding.hostId && (!computeBinding.sessionId || computeBinding.sessionId === previousSessionId)) {
      computeBinding = { ...computeBinding, sessionId: resolvedId };
    }
    updatedAt = new Date().toISOString();
    persist();

    return {
      ok: true,
      sessionId: activeSessionId,
      alias: resolvedAlias,
      previousSessionId,
      reason,
      updatedAt,
    };
  }

  function resolveSession(overrideSessionIdOrAlias = '') {
    const trimmed = typeof overrideSessionIdOrAlias === 'string' ? overrideSessionIdOrAlias.trim() : '';
    if (trimmed) {
      const matched = lookupAlias(trimmed);
      if (matched) {
        return { ok: true, sessionId: matched.sessionId, source: 'override' };
      }
      if (isValidSessionId(trimmed)) {
        return { ok: true, sessionId: trimmed, source: 'override' };
      }
      return { ok: false, error: `Invalid sessionId or unknown alias: "${trimmed}".` };
    }

    if (activeSessionId) {
      return { ok: true, sessionId: activeSessionId, source: 'active' };
    }
    return {
      ok: false,
      error: 'No active session bound. Call robot.bind_session or POST /control/session first.',
    };
  }

  function parseVoiceCommand(transcript) {
    if (typeof transcript !== 'string') return { matched: false };
    const cleaned = transcript.trim().replace(/[。！？!?.，,；;\s]+$/u, '');
    if (!cleaned) return { matched: false };

    // Chinese default session switch
    if (/^(?:请|帮我)?(?:切换|切|换|回到|返回)到?(?:默认会话|默认)(?:吧|一下)?$/u.test(cleaned)) {
      return { matched: true, target: 'default' };
    }

    // English default session switch
    if (/^(?:please\s+)?(?:switch|change|bind|go)(?:\s+session)?\s+(?:to\s+)?(?:the\s+)?default(?:\s+session)?$/i.test(cleaned)) {
      return { matched: true, target: 'default' };
    }

    // Chinese chief switch
    if (/^(?:请|帮我)?(?:切换|切|换|连接|绑定)到?(?:总管|大总管|chief)(?:会话)?(?:吧|一下)?$/iu.test(cleaned)) {
      return { matched: true, target: 'chief' };
    }

    // Explicit Chinese session switch: 切换到会话 <id/alias>, 绑定会话 <id/alias>
    const zhExplicit = cleaned.match(
      /^(?:请|帮我)?(?:切换|切|换|绑定|连接)到?(?:会话|对话|频道)\s*[:：]?\s*([^\s]+)$/u,
    );
    if (zhExplicit) {
      const target = zhExplicit[1].trim();
      if (target === '默认') return { matched: true, target: 'default' };
      if (target === '总管' || target === '大总管') return { matched: true, target: 'chief' };
      return { matched: true, target };
    }

    // Chinese alias or ASCII session ID switch: 切换到 <alias/id>, 切到 chief
    const zhShort = cleaned.match(/^(?:请|帮我)?(?:切换|切|绑定)到\s*([^\s]+)$/u);
    if (zhShort) {
      const candidate = zhShort[1].trim();
      const lower = candidate.toLowerCase();
      if (lower === 'chief' || lower === 'default' || Object.prototype.hasOwnProperty.call(aliasMap, lower)) {
        return { matched: true, target: lower };
      }
      if (SESSION_ID_PATTERN.test(candidate)) {
        return { matched: true, target: candidate };
      }
    }

    // English session/alias switch: switch session to <target>, switch to chief
    const enMatch = cleaned.match(
      /^(?:please\s+)?(?:switch|change|bind|connect)(?:\s+session)?\s+to\s+([a-zA-Z0-9_.:-]+)$/i,
    );
    if (enMatch) {
      const candidate = enMatch[1].trim();
      const lower = candidate.toLowerCase();
      if (lower === 'chief' || lower === 'default' || Object.prototype.hasOwnProperty.call(aliasMap, lower)) {
        return { matched: true, target: lower };
      }
      return { matched: true, target: candidate };
    }

    return { matched: false };
  }

  return {
    getActiveSession,
    getComputeBinding,
    getSpeechConfig,
    setSpeechConfig,
    getVolume,
    setVolume,
    getSpeedPreset,
    setSpeedPreset,
    bindSession,
    bindCompute,
    setAlias,
    resolveSession,
    parseVoiceCommand,
  };
}
