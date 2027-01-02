import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  normalizeAdaptiveProfile,
  applyManualEnrollmentSample,
  tryAdaptiveSelfEnroll,
  evaluateStickyFallback,
} from './voiceprintAdaptive.mjs';
import { extractVoiceprintSegments, resolveEnrollmentSample, resolveVoiceprintTurn } from './voiceprintDiarization.mjs';

export const DEFAULT_VOICEPRINT_MIN_SCORE = 0.78;
export const DEFAULT_VOICEPRINT_MIN_RMS = 120;

const BAND_COUNT = 16;
const MIN_FREQ_HZ = 120;
const MAX_FREQ_HZ = 6800;
const MIN_VOICED_FRAMES = 4;
const MAX_ANALYZED_FRAMES = 160;
const MAX_PROFILES = 20;
const MAX_NAME_LENGTH = 32;
export const MIN_VOICEPRINT_SCORE = 0.35;
export const MAX_VOICEPRINT_SCORE = 0.98;
const VALID_GATE_POLICIES = new Set(['off', 'tag', 'enrolled_only']);

export function enrollmentErrorCode(result) {
  const code = result?.code || result?.errorCode || result?.error || result?.reason;
  switch (code) {
    case 'Unbind the owner before re-enrollment.': return 'owner_bound';
    case `Maximum of ${MAX_PROFILES} profiles reached.`: return 'profile_limit';
    case `Name must be 1..${MAX_NAME_LENGTH} characters.`: return 'invalid_name';
    default: return code;
  }
}

function normalizeMinScore(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= MIN_VOICEPRINT_SCORE && n <= MAX_VOICEPRINT_SCORE ? n : null;
}

const filterbankCache = new Map();
const hannCache = new Map();

const hzToMel = (hz) => 2595 * Math.log10(1 + hz / 700);
const melToHz = (mel) => 700 * (10 ** (mel / 2595) - 1);

function getHannWindow(frameSize) {
  let win = hannCache.get(frameSize);
  if (!win) {
    win = new Float64Array(frameSize);
    const denom = Math.max(1, frameSize - 1);
    for (let i = 0; i < frameSize; i += 1) win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
    hannCache.set(frameSize, win);
  }
  return win;
}

function getGoertzelBank(sampleRate) {
  let bank = filterbankCache.get(sampleRate);
  if (bank) return bank;
  const minMel = hzToMel(MIN_FREQ_HZ);
  const maxMel = hzToMel(Math.max(MIN_FREQ_HZ + 100, Math.min(MAX_FREQ_HZ, sampleRate * 0.45)));
  const step = (maxMel - minMel) / BAND_COUNT;
  bank = [];
  for (let b = 0; b < BAND_COUNT; b += 1) {
    // Two sub-band probes per mel band capture narrow harmonics without losing speed.
    const f1 = melToHz(minMel + (b + 0.3) * step);
    const f2 = melToHz(minMel + (b + 0.7) * step);
    bank.push([2 * Math.cos((2 * Math.PI * f1) / sampleRate), 2 * Math.cos((2 * Math.PI * f2) / sampleRate)]);
  }
  filterbankCache.set(sampleRate, bank);
  return bank;
}

function goertzelPower(frame, coeff) {
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const s0 = frame[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return power > 0 ? power : 0;
}

function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  return Number.isFinite(norm) && norm > 0 ? vec.map((v) => v / norm) : vec.map(() => 0);
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isValidEmbedding(vec) {
  if (!Array.isArray(vec) || vec.length === 0) return false;
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
    sumSq += v * v;
  }
  return Number.isFinite(sumSq) && sumSq > 0;
}

function validateNewProfileName(rawName, label = 'Name') {
  if (typeof rawName !== 'string') {
    return { ok: false, error: `${label} must be a non-empty string (1..${MAX_NAME_LENGTH} characters).` };
  }
  if (CONTROL_CHAR_RE.test(rawName)) {
    return { ok: false, error: `${label} must not contain control characters or illegal whitespace.` };
  }
  const cleanName = rawName.trim();
  if (!cleanName || cleanName.length > MAX_NAME_LENGTH) {
    return { ok: false, error: `${label} must be 1..${MAX_NAME_LENGTH} characters.` };
  }
  return { ok: true, value: cleanName };
}

function findProfileIndex(list, key) {
  const byId = list.findIndex((p) => p.id === key);
  if (byId !== -1) return byId;
  const lower = key.toLowerCase();
  return list.findIndex((p) => p.name.toLowerCase() === lower);
}

function pickMergeField(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  let fallback;
  let hasFallback = false;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k) || obj[k] === undefined) continue;
    const v = obj[k];
    if (typeof v !== 'string') return v;
    if (v.trim()) return v;
    if (!hasFallback) { fallback = v; hasFallback = true; }
  }
  return hasFallback ? fallback : undefined;
}

export function resolveMergePayload(payload) {
  const source = pickMergeField(payload, ['source', 'sourceId', 'sourceName', 'from', 'name', 'id']);
  const rawTarget = pickMergeField(payload, ['target', 'targetId', 'targetName', 'to', 'into']);
  const hasExplicitNewName = Boolean(payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'newName') && payload.newName !== undefined);
  if (rawTarget === undefined && hasExplicitNewName) {
    return { source, target: payload.newName, options: undefined };
  }
  return { source, target: rawTarget, options: hasExplicitNewName ? { newName: payload.newName } : undefined };
}

function stripWavHeader(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length >= 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return buf.subarray(44);
  }
  return buf;
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]);
    const b = Number(vecB[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

export function extractSpectralVoiceprint(pcm16Buffer, { sampleRate = 16000, minRms = DEFAULT_VOICEPRINT_MIN_RMS } = {}) {
  const safeRate = Math.max(8000, Math.floor(Number(sampleRate) || 16000));
  const rmsFloor = Number.isFinite(Number(minRms)) && Number(minRms) > 0 ? Number(minRms) : DEFAULT_VOICEPRINT_MIN_RMS;
  const raw = stripWavHeader(pcm16Buffer);
  const totalSamples = Math.floor(raw.length / 2);
  const frameSize = Math.max(32, Math.round(safeRate * 0.025));
  const hopSize = Math.max(16, Math.floor(frameSize / 2));

  if (totalSamples < frameSize) {
    let sumSq = 0;
    for (let i = 0; i < totalSamples; i += 1) { const s = raw.readInt16LE(i * 2); sumSq += s * s; }
    return { ok: false, embedding: null, rms: totalSamples > 0 ? Math.round(Math.sqrt(sumSq / totalSamples)) : 0, voicedFrames: 0 };
  }

  const totalFrames = Math.floor((totalSamples - frameSize) / hopSize) + 1;
  const frameStep = totalFrames > MAX_ANALYZED_FRAMES ? Math.max(1, Math.floor(totalFrames / MAX_ANALYZED_FRAMES)) : 1;
  const hann = getHannWindow(frameSize);
  const bank = getGoertzelBank(safeRate);
  const windowed = new Float64Array(frameSize);
  const frameLogBands = new Float64Array(BAND_COUNT);
  const sumBands = new Float64Array(BAND_COUNT);
  const sumSqBands = new Float64Array(BAND_COUNT);
  let voicedFrames = 0;
  let voicedRmsSum = 0;
  let allRmsSum = 0;
  let evaluatedFrames = 0;

  for (let f = 0; f < totalFrames; f += frameStep) {
    const startSample = f * hopSize;
    let sumSq = 0;
    for (let i = 0; i < frameSize; i += 1) { const s = raw.readInt16LE((startSample + i) * 2); sumSq += s * s; }
    const frameRms = Math.sqrt(sumSq / frameSize);
    allRmsSum += frameRms;
    evaluatedFrames += 1;
    if (frameRms < rmsFloor) continue;

    voicedFrames += 1;
    voicedRmsSum += frameRms;
    const invRms = 1 / frameRms;
    for (let i = 0; i < frameSize; i += 1) windowed[i] = raw.readInt16LE((startSample + i) * 2) * invRms * hann[i];

    let frameMean = 0;
    for (let b = 0; b < BAND_COUNT; b += 1) {
      const power = 0.5 * (goertzelPower(windowed, bank[b][0]) + goertzelPower(windowed, bank[b][1]));
      frameLogBands[b] = Math.log(1e-6 + power / (frameSize * frameSize));
      frameMean += frameLogBands[b];
    }
    frameMean /= BAND_COUNT;
    for (let b = 0; b < BAND_COUNT; b += 1) {
      const centered = frameLogBands[b] - frameMean;
      sumBands[b] += centered;
      sumSqBands[b] += centered * centered;
    }
  }

  if (voicedFrames < MIN_VOICED_FRAMES) {
    const avgRms = voicedFrames > 0 ? voicedRmsSum / voicedFrames : (evaluatedFrames > 0 ? allRmsSum / evaluatedFrames : 0);
    return { ok: false, embedding: null, rms: Math.round(avgRms), voicedFrames };
  }

  const rawVec = new Array(BAND_COUNT * 2);
  for (let b = 0; b < BAND_COUNT; b += 1) {
    const mean = sumBands[b] / voicedFrames;
    rawVec[b] = mean;
    rawVec[BAND_COUNT + b] = Math.sqrt(Math.max(0, sumSqBands[b] / voicedFrames - mean * mean));
  }
  return { ok: true, embedding: l2Normalize(rawVec), rms: Math.round(voicedRmsSum / voicedFrames), voicedFrames };
}

const sanitizeProfile = ({ id, name, samples, updatedAt, prototypes, autoSamples, boundMemberId }) => ({
  id, name, samples, updatedAt, boundMemberId,
  ...(Array.isArray(prototypes) && prototypes.length > 0 ? { prototypeCount: prototypes.length } : {}),
  ...(Number(autoSamples) > 0 ? { autoSamples: Math.floor(Number(autoSamples)) } : {}),
});

export function createSpeakerProfileStore({
  storePath = '', gatePolicy = undefined, minScore = DEFAULT_VOICEPRINT_MIN_SCORE, minMargin = 0.05,
  minRms = DEFAULT_VOICEPRINT_MIN_RMS, externalExtractor = null, backend = '', autoAdapt = true, now = () => Date.now(), logger = console,
} = {}) {
  const safeStorePath = typeof storePath === 'string' ? storePath.trim() : '';
  let activeMinScore = normalizeMinScore(minScore) ?? DEFAULT_VOICEPRINT_MIN_SCORE;
  const parsedMinRms = (typeof minRms === 'string' && !minRms.trim()) ? NaN : Number(minRms);
  const safeMinRms = Number.isFinite(parsedMinRms) && parsedMinRms > 0 ? parsedMinRms : DEFAULT_VOICEPRINT_MIN_RMS;
  const safeMinMargin = Number.isFinite(minMargin) && minMargin >= 0 && minMargin <= 2 ? minMargin : 0.05;
  const activeBackend = String(backend || (typeof externalExtractor === 'function' ? 'external' : 'spectral'));
  let activeGatePolicy = VALID_GATE_POLICIES.has(gatePolicy) ? gatePolicy : 'tag';
  let voiceprintAutoReadonlyHandoff = false;
  let profiles = [];
  const persistedSettings = {};
  const stickySpeakers = new Map();
  const lastAdaptedAt = new Map();

  if (safeStorePath && existsSync(safeStorePath)) {
    try {
      const parsed = JSON.parse(readFileSync(safeStorePath, 'utf8'));
      if (VALID_GATE_POLICIES.has(parsed?.gatePolicy)) {
        activeGatePolicy = parsed.gatePolicy;
        persistedSettings.voiceprintGatePolicy = true;
      }
      const persistedMinScore = normalizeMinScore(parsed?.minScore);
      if (persistedMinScore !== null) {
        activeMinScore = persistedMinScore;
        persistedSettings.voiceprintMinScore = true;
      }
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.profiles) ? parsed.profiles : []);
      profiles = list
        .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.embedding) && p.embedding.length > 0)
        .slice(0, MAX_PROFILES)
        .map(normalizeAdaptiveProfile);
      const owners = profiles.filter((p) => p.boundMemberId === 'owner');
      if (owners.length !== 1 || profiles.filter((p) => p.id === owners[0].id).length !== 1) {
        for (const p of owners) p.boundMemberId = '';
      }
      voiceprintAutoReadonlyHandoff = parsed?.voiceprintAutoReadonlyHandoff === true;
      if (typeof parsed?.voiceprintAutoReadonlyHandoff === 'boolean') persistedSettings.voiceprintOwner = true;
      logger?.info?.(`[speaker-profile] restored ${profiles.length} profile(s), gatePolicy=${activeGatePolicy}, minScore=${activeMinScore} from ${safeStorePath}`);
    } catch (err) {
      logger?.warn?.(`[speaker-profile] failed to load ${safeStorePath}: ${err.message}`);
      profiles = [];
    }
  }

  function persist({ gatePolicy = activeGatePolicy, minScore = activeMinScore, nextProfiles = profiles, auto = voiceprintAutoReadonlyHandoff } = {}) {
    if (!safeStorePath) return;
    const dir = dirname(safeStorePath);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmpPath = `${safeStorePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify({ version: 1, gatePolicy, minScore, profiles: nextProfiles, voiceprintAutoReadonlyHandoff: auto }, null, 2), 'utf8');
    renameSync(tmpPath, safeStorePath);
    Object.assign(persistedSettings, { voiceprintGatePolicy: true, voiceprintMinScore: true, voiceprintOwner: true });
  }

  const extract = (pcm16Buffer, sampleRate) => (
    typeof externalExtractor === 'function'
      ? externalExtractor(pcm16Buffer, { sampleRate, minRms: safeMinRms })
      : extractSpectralVoiceprint(pcm16Buffer, { sampleRate, minRms: safeMinRms })
  );

  return {
    getInfo: () => ({ backend: activeBackend, minScore: activeMinScore, minRms: safeMinRms, gatePolicy: activeGatePolicy, profileCount: profiles.length, voiceprintAutoReadonlyHandoff }),
    listProfiles: () => profiles.map(sanitizeProfile),
    getGatePolicy: () => activeGatePolicy,
    getPersistedSettings: () => ({ ...persistedSettings }),
    setOwnerBinding(target) {
      let owner;
      if (target) {
        const { id, name } = target;
        if (Boolean(id) === Boolean(name)) return { ok: false, error: 'Specify one profile id or name.' };
        const hits = profiles.filter((p) => id ? p.id === id : p.name.toLowerCase() === name.trim().toLowerCase());
        if (hits.length !== 1 || !hits[0].id) return { ok: false, error: 'Missing or ambiguous owner profile.' };
        owner = hits[0];
      }
      const nextProfiles = profiles.map((p) => ({ ...p, boundMemberId: p === owner ? 'owner' : '' }));
      persist({ nextProfiles });
      profiles = nextProfiles;
      stickySpeakers.clear();
      return { ok: true };
    },
    setAutoHandoff(enabled) {
      if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean.' };
      persist({ auto: enabled });
      voiceprintAutoReadonlyHandoff = enabled;
      return { ok: true };
    },
    setGatePolicy(policy) {
      if (!VALID_GATE_POLICIES.has(policy)) throw new Error(`Invalid gatePolicy "${policy}". Expected "off", "tag", or "enrolled_only".`);
      persist({ gatePolicy: policy });
      activeGatePolicy = policy;
      return activeGatePolicy;
    },
    setMinScore(value) {
      const normalized = normalizeMinScore(value);
      if (normalized === null) {
        return { ok: false, error: `minScore must be a finite number between ${MIN_VOICEPRINT_SCORE} and ${MAX_VOICEPRINT_SCORE}.` };
      }
      persist({ minScore: normalized });
      activeMinScore = normalized;
      stickySpeakers.clear();
      return { ok: true, minScore: activeMinScore };
    },

    async enroll(name, pcm16Buffer, { sampleRate = 16000, force = false } = {}) {
      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!cleanName || cleanName.length > MAX_NAME_LENGTH) return { ok: false, code: 'invalid_name', error: `Name must be 1..${MAX_NAME_LENGTH} characters.` };
      const extracted = await extractVoiceprintSegments(pcm16Buffer, { sampleRate, extract, minRms: safeMinRms, enrollment: true });
      const existing = profiles.find((p) => p.name.toLowerCase() === cleanName.toLowerCase());
      if (existing?.boundMemberId === 'owner') return { ok: false, code: 'owner_bound', error: 'Unbind the owner before re-enrollment.' };
      const sample = resolveEnrollmentSample(extracted, profiles, existing, {
        minScore: activeMinScore, minFloor: MIN_VOICEPRINT_SCORE, minRms: safeMinRms, minMargin: safeMinMargin,
      }, force === true);
      if (!sample.ok) return sample;
      const newEmb = sample.embedding;
      const nowIso = new Date(now()).toISOString();
      if (existing) {
        const updated = applyManualEnrollmentSample(existing, newEmb);
        existing.embedding = updated.embedding;
        existing.anchor = updated.anchor;
        existing.prototypes = updated.prototypes;
        existing.samples = updated.samples;
        existing.autoSamples = updated.autoSamples ?? existing.autoSamples ?? 0;
        existing.name = cleanName;
        existing.updatedAt = nowIso;
        persist();
        return { ok: true, profile: sanitizeProfile(existing) };
      }
      if (profiles.length >= MAX_PROFILES) return { ok: false, code: 'profile_limit', error: `Maximum of ${MAX_PROFILES} profiles reached.` };
      const created = normalizeAdaptiveProfile({ id: randomUUID(), name: cleanName, embedding: newEmb, samples: 1, updatedAt: nowIso });
      profiles.push(created);
      persist();
      return { ok: true, profile: sanitizeProfile(created) };
    },

    deleteProfile(nameOrId) {
      const key = typeof nameOrId === 'string' ? nameOrId.trim() : '';
      if (!key) return { ok: true, removed: false };
      const lower = key.toLowerCase();
      const idx = profiles.findIndex((p) => p.id === key || p.name.toLowerCase() === lower);
      if (idx === -1) return { ok: true, removed: false };
      const nextProfiles = profiles.filter((_, i) => i !== idx);
      persist({ nextProfiles });
      profiles = nextProfiles;
      stickySpeakers.clear();
      return { ok: true, removed: true };
    },

    renameProfile(nameOrId, newName) {
      const key = typeof nameOrId === 'string' ? nameOrId.trim() : '';
      const cleanName = typeof newName === 'string' ? newName.trim() : '';
      if (!key) return { ok: false, error: 'Profile name or id is required.' };
      if (!cleanName || cleanName.length > MAX_NAME_LENGTH) {
        return { ok: false, error: `Name must be 1..${MAX_NAME_LENGTH} characters.` };
      }
      const lower = key.toLowerCase();
      const idx = profiles.findIndex((p) => p.id === key || p.name.toLowerCase() === lower);
      if (idx === -1) return { ok: false, error: 'Profile not found.' };
      const target = profiles[idx];
      const duplicate = profiles.find((p, i) => i !== idx && p.name.toLowerCase() === cleanName.toLowerCase());
      if (duplicate) return { ok: false, error: `Profile "${cleanName}" already exists.` };
      const previousName = target.name;
      target.name = cleanName;
      target.updatedAt = new Date().toISOString();
      persist();
      return { ok: true, profile: sanitizeProfile(target), previousName };
    },

    /**
     * Merge `sourceNameOrId` into `targetNameOrIdOrNewName`:
     * - If target resolves to another existing profile (by id or normalized name),
     *   merges embeddings via sample-weighted average + L2 re-normalization, sums
     *   samples, retains target's id, removes source, and persists atomically.
     *   Optional 3rd arg (`newName` string or `{ newName }`) renames the merged profile.
     * - If target does not match an existing profile (and no extra `newName` is passed),
     *   validates target as a new 1..32-char name, renames source in place, and persists.
     * Rejects invalid inputs or incompatible embeddings without mutating any state.
     */
    mergeProfiles(sourceNameOrId, targetNameOrIdOrNewName, optionsOrNewName) {
      if (typeof sourceNameOrId !== 'string') {
        return { ok: false, error: 'Source profile name or id must be a non-empty string.' };
      }
      if (typeof targetNameOrIdOrNewName !== 'string') {
        return { ok: false, error: 'Target profile name, id, or new name must be a non-empty string.' };
      }
      if (CONTROL_CHAR_RE.test(sourceNameOrId)) {
        return { ok: false, error: 'Source identifier must not contain control characters or illegal whitespace.' };
      }
      if (CONTROL_CHAR_RE.test(targetNameOrIdOrNewName)) {
        return { ok: false, error: 'Target identifier must not contain control characters or illegal whitespace.' };
      }
      const sourceKey = sourceNameOrId.trim();
      const targetKey = targetNameOrIdOrNewName.trim();
      if (!sourceKey) return { ok: false, error: 'Source profile name or id is required.' };
      if (!targetKey) return { ok: false, error: 'Target profile name, id, or new name is required.' };

      let hasExplicitNewName = false;
      let explicitNewName = '';
      if (optionsOrNewName !== undefined) {
        if (typeof optionsOrNewName === 'string') {
          hasExplicitNewName = true;
          const check = validateNewProfileName(optionsOrNewName, 'newName');
          if (!check.ok) return check;
          explicitNewName = check.value;
        } else if (optionsOrNewName && typeof optionsOrNewName === 'object' && !Array.isArray(optionsOrNewName)) {
          if (Object.prototype.hasOwnProperty.call(optionsOrNewName, 'newName') && optionsOrNewName.newName !== undefined) {
            hasExplicitNewName = true;
            const check = validateNewProfileName(optionsOrNewName.newName, 'newName');
            if (!check.ok) return check;
            explicitNewName = check.value;
          }
        } else {
          return { ok: false, error: 'Invalid merge options.' };
        }
      }

      const sourceIdx = findProfileIndex(profiles, sourceKey);
      if (sourceIdx === -1) return { ok: false, error: 'Source profile not found.' };
      const source = profiles[sourceIdx];

      const targetIdx = findProfileIndex(profiles, targetKey);
      if (targetIdx === sourceIdx) {
        return { ok: false, error: 'Cannot merge a profile into itself.' };
      }

      if (targetIdx !== -1) {
        const target = profiles[targetIdx];
        if (hasExplicitNewName) {
          const conflict = profiles.find((p, i) => i !== sourceIdx && i !== targetIdx && p.name.toLowerCase() === explicitNewName.toLowerCase());
          if (conflict) return { ok: false, error: `Profile "${explicitNewName}" already exists.` };
        }
        if (!Array.isArray(source.embedding) || source.embedding.length === 0 || !Array.isArray(target.embedding) || target.embedding.length === 0) {
          return { ok: false, error: 'Profile embedding is invalid.' };
        }
        if (source.embedding.length !== target.embedding.length) {
          return { ok: false, error: `Incompatible embedding dimensions (${source.embedding.length} vs ${target.embedding.length}).` };
        }
        if (!isValidEmbedding(source.embedding) || !isValidEmbedding(target.embedding)) {
          return { ok: false, error: 'Profile embedding contains invalid or zero-norm values.' };
        }

        const wSource = Math.max(1, Math.floor(Number(source.samples) || 1));
        const wTarget = Math.max(1, Math.floor(Number(target.samples) || 1));
        const totalSamples = wTarget + wSource;
        const srcUnit = l2Normalize(source.embedding);
        const tgtUnit = l2Normalize(target.embedding);
        const weighted = tgtUnit.map((v, idx) => (v * wTarget + srcUnit[idx] * wSource) / totalSamples);
        const mergedEmbedding = l2Normalize(weighted);
        if (!isValidEmbedding(mergedEmbedding)) {
          return { ok: false, error: 'Merged embedding has zero norm.' };
        }

        const now = new Date().toISOString();
        const finalName = hasExplicitNewName ? explicitNewName : target.name;
        const mergedTarget = normalizeAdaptiveProfile({
          id: target.id,
          // Combining embeddings changes identity; require a new explicit binding.
          boundMemberId: '',
          name: finalName,
          embedding: mergedEmbedding,
          anchor: mergedEmbedding,
          samples: totalSamples,
          autoSamples: (Number(target.autoSamples) || 0) + (Number(source.autoSamples) || 0),
          updatedAt: now,
        });
        const nextProfiles = profiles
          .filter((_, i) => i !== sourceIdx)
          .map((p) => (p.id === target.id ? mergedTarget : p));
        persist({ nextProfiles });
        profiles = nextProfiles;
        stickySpeakers.clear();
        return {
          ok: true,
          merged: true,
          profile: sanitizeProfile(mergedTarget),
          mergedFrom: sanitizeProfile(source),
          removedId: source.id,
          previousName: target.name,
        };
      }

      // Target does not exist yet: merge-with-rename to a new profile name.
      if (hasExplicitNewName) {
        return { ok: false, error: 'Target profile not found.' };
      }
      const nameCheck = validateNewProfileName(targetNameOrIdOrNewName);
      if (!nameCheck.ok) return nameCheck;
      if (!isValidEmbedding(source.embedding)) {
        return { ok: false, error: 'Profile embedding contains invalid or zero-norm values.' };
      }
      const now = new Date().toISOString();
      const updatedSource = {
        ...source,
        boundMemberId: '',
        name: nameCheck.value,
        updatedAt: now,
      };
      const nextProfiles = profiles.map((p, i) => (i === sourceIdx ? updatedSource : p));
      persist({ nextProfiles });
      profiles = nextProfiles;
      stickySpeakers.clear();
      return {
        ok: true,
        merged: false,
        renamed: true,
        profile: sanitizeProfile(updatedSource),
        previousName: source.name,
      };
    },

    clearProfiles() {
      const count = profiles.length;
      persist({ nextProfiles: [] });
      profiles = [];
      stickySpeakers.clear();
      lastAdaptedAt.clear();
      return { ok: true, count };
    },

    async identify(pcm16Buffer, { sampleRate = 16000, stickyKey = '', autoAdapt: turnAutoAdapt = autoAdapt, minMargin: turnMinMargin = safeMinMargin, utterances, truncated = false } = {}) {
      if (activeGatePolicy === 'off') {
        return {
          enrolledCount: profiles.length, matched: false, speakerName: '', score: 0, rms: 0,
          shouldDrop: false, reason: 'gate_off', gatePolicy: 'off', minScore: activeMinScore, profileCount: profiles.length,
        };
      }
      if (profiles.length === 0) {
        return { enrolledCount: 0, matched: false, speakerName: '', score: 0, rms: 0, shouldDrop: false, reason: 'no_profiles' };
      }
      const extracted = await extractVoiceprintSegments(pcm16Buffer, { sampleRate, utterances, extract, minRms: safeMinRms });
      if (truncated) extracted.complete = false;
      const requiredMargin = Number.isFinite(turnMinMargin) && turnMinMargin >= 0 && turnMinMargin <= 2 ? turnMinMargin : safeMinMargin;
      const nowMs = now();
      const cleanStickyKey = String(stickyKey || '').trim();
      const { cleanMatch, sticky, representative, voicedDurationMs, summary, evidence } = resolveVoiceprintTurn(extracted, profiles, {
        minScore: activeMinScore, minFloor: MIN_VOICEPRINT_SCORE, minRms: safeMinRms, minMargin: requiredMargin,
        gatePolicy: activeGatePolicy,
        stickyFallback: ({ bestProfile, score, secondBestScore, effectiveMinScore, rms }) => Boolean(cleanStickyKey) && evaluateStickyFallback({
          stickyRecord: stickySpeakers.get(cleanStickyKey) || null,
          bestProfile, bestScore: score, secondBestScore, effectiveMinScore,
          durationMs: extracted.durationMs, rms, minRms: safeMinRms, nowMs,
        }).matched,
      });
      let adapted = false;
      if (cleanMatch || sticky) {
        const { bestProfile, embedding, score, secondBestScore, effectiveMinScore, rms } = cleanMatch || representative;
        if (cleanStickyKey) stickySpeakers.set(cleanStickyKey, { id: bestProfile.id, name: bestProfile.name, atMs: nowMs, score });
        if (!sticky && bestProfile.boundMemberId !== 'owner' && turnAutoAdapt !== false) {
          const adaptRes = tryAdaptiveSelfEnroll(bestProfile, embedding, {
            bestScore: score, secondBestScore, profileCount: profiles.length, effectiveMinScore,
            durationMs: voicedDurationMs, rms, backend: activeBackend,
            lastAdaptedAtMs: lastAdaptedAt.get(bestProfile.id) || 0, nowMs,
          });
          if (adaptRes.adapted) {
            adapted = true;
            lastAdaptedAt.set(bestProfile.id, nowMs);
            try { persist(); } catch (err) { logger?.warn?.(`[speaker-profile] auto-adapt persist failed: ${err?.message || err}`); }
          }
        }
      }
      return {
        ...summary, enrolledCount: profiles.length, gatePolicy: activeGatePolicy, minScore: activeMinScore,
        evidence: {
          ...evidence, minMargin: requiredMargin, verifiedAt: new Date(nowMs).toISOString(),
          profileId: cleanMatch?.bestProfile.id || '', boundMemberId: cleanMatch?.bestProfile.boundMemberId || '',
          autoReadonlyEnabled: voiceprintAutoReadonlyHandoff,
        },
        ...(sticky ? { sticky: true } : {}),
        ...(adapted ? { adapted: true } : {}),
      };
    },
  };
}

export function buildVoiceprintSnapshot(speakerProfiles) {
  if (!speakerProfiles) return null;
  const info = typeof speakerProfiles.getInfo === 'function' ? speakerProfiles.getInfo() : {};
  const rawList = typeof speakerProfiles.listProfiles === 'function' ? speakerProfiles.listProfiles() : [];
  const profiles = (Array.isArray(rawList) ? rawList : []).map((p) => ({
    id: String(p?.id || ''),
    name: String(p?.name || ''),
    isOwnerBound: p?.boundMemberId === 'owner',
    sampleCount: Math.max(1, Math.floor(Number(p?.sampleCount ?? p?.samples) || 1)),
    ...(Number(p?.prototypeCount) > 1 ? { prototypeCount: Math.floor(Number(p.prototypeCount)) } : {}),
    ...(Number(p?.autoSamples) > 0 ? { autoSamples: Math.floor(Number(p.autoSamples)) } : {}),
    updatedAt: typeof p?.updatedAt === 'string' ? p.updatedAt : '',
  }));
  const owner = profiles.find((p) => p.isOwnerBound);
  return {
    ownerProfileId: owner?.id || '', ownerProfileName: owner?.name || '',
    voiceprintAutoReadonlyHandoff: info.voiceprintAutoReadonlyHandoff === true,
    backend: String(info.backend || 'spectral'),
    minScore: Number.isFinite(Number(info.minScore)) ? Number(info.minScore) : DEFAULT_VOICEPRINT_MIN_SCORE,
    gatePolicy: String(info.gatePolicy || (typeof speakerProfiles.getGatePolicy === 'function' ? speakerProfiles.getGatePolicy() : 'tag')),
    profileCount: profiles.length,
    profiles,
  };
}

export function manageVoiceprints(speakerProfiles, payload = {}) {
  if (!speakerProfiles) return { ok: false, error: 'Speaker profiles unsupported.' };
  const action = String(payload?.action || 'list').trim().toLowerCase();
  try {
    switch (action) {
      case 'list':
        return { ok: true, voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      case 'bind_owner':
      case 'unbind_owner':
      case 'set_auto_handoff': {
        const result = action === 'set_auto_handoff'
          ? speakerProfiles.setAutoHandoff(payload.enabled)
          : speakerProfiles.setOwnerBinding(action === 'bind_owner' ? payload : null);
        return { ...result, voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      case 'set_policy': {
        const gatePolicy = speakerProfiles.setGatePolicy(payload?.gatePolicy);
        return { ok: true, gatePolicy, voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      case 'set_min_score': {
        const res = typeof speakerProfiles.setMinScore === 'function'
          ? speakerProfiles.setMinScore(payload?.minScore)
          : { ok: false, error: 'setMinScore unsupported.' };
        return { ...(res && typeof res === 'object' ? res : { ok: Boolean(res) }), voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      case 'delete': {
        const res = speakerProfiles.deleteProfile(payload?.name || payload?.id || '');
        return { ...(res && typeof res === 'object' ? res : { ok: Boolean(res) }), voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      case 'rename': {
        const res = typeof speakerProfiles.renameProfile === 'function'
          ? speakerProfiles.renameProfile(payload?.name || payload?.id || '', payload?.newName ?? payload?.to ?? '')
          : { ok: false, error: 'renameProfile unsupported.' };
        return { ...(res && typeof res === 'object' ? res : { ok: Boolean(res) }), voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      case 'merge': {
        const { source, target, options } = resolveMergePayload(payload);
        const res = typeof speakerProfiles.mergeProfiles === 'function'
          ? (options !== undefined
            ? speakerProfiles.mergeProfiles(source, target, options)
            : speakerProfiles.mergeProfiles(source, target))
          : { ok: false, error: 'mergeProfiles unsupported.' };
        return { ...(res && typeof res === 'object' ? res : { ok: Boolean(res) }), voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      case 'clear': {
        const res = speakerProfiles.clearProfiles();
        return { ...(res && typeof res === 'object' ? res : { ok: Boolean(res) }), voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
      }
      default:
        return { ok: false, error: `Unknown voiceprint action: ${action}`, voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err), voiceprints: buildVoiceprintSnapshot(speakerProfiles) };
  }
}

export function handleControlVoiceprints(speakerProfiles, body = {}) {
  if (!speakerProfiles) return { ok: false, error: 'Speaker profiles unsupported.' };
  const wrap = (r, extra = {}) => ({
    ...extra,
    ...(r && typeof r === 'object' ? r : { ok: Boolean(r) }),
    gatePolicy: speakerProfiles.getGatePolicy(),
    profiles: speakerProfiles.listProfiles(),
  });
  if (body?.action === 'clear') {
    return wrap(speakerProfiles.clearProfiles(), { ok: true });
  }
  if (body?.action === 'delete') {
    return wrap(speakerProfiles.deleteProfile(body.name || body.id || ''));
  }
  if (body?.action === 'rename') {
    const r = typeof speakerProfiles.renameProfile === 'function'
      ? speakerProfiles.renameProfile(body.name || body.id || '', body.newName ?? body.to ?? '')
      : { ok: false, error: 'renameProfile unsupported.' };
    return wrap(r);
  }
  if (body?.action === 'merge') {
    const { source, target, options } = resolveMergePayload(body);
    const r = typeof speakerProfiles.mergeProfiles === 'function'
      ? (options !== undefined
        ? speakerProfiles.mergeProfiles(source, target, options)
        : speakerProfiles.mergeProfiles(source, target))
      : { ok: false, error: 'mergeProfiles unsupported.' };
    return wrap(r);
  }
  if (body?.action === 'set_min_score') {
    return wrap(manageVoiceprints(speakerProfiles, body));
  }
  if (body?.gatePolicy !== undefined) {
    try {
      const r = speakerProfiles.setGatePolicy(body.gatePolicy);
      return wrap(r && typeof r === 'object' ? r : { ok: true });
    } catch (err) {
      return { ok: false, error: err?.message || 'Invalid gatePolicy.' };
    }
  }
  return { ok: false, error: 'Expected gatePolicy or action (delete|clear|rename|merge|set_min_score).' };
}
