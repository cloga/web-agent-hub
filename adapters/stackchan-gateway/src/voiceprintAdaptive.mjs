export const MAX_PROTOTYPES_PER_PROFILE = 5;
export const STICKY_WINDOW_MS = 15_000;
export const SHORT_UTTERANCE_MS = 1500;
export const MEDIUM_UTTERANCE_MS = 2500;
export const MIN_REAL_SPEECH_DURATION_MS = 200;
export const AUTO_ADAPT_MIN_DURATION_MS = 1800;
export const AUTO_ADAPT_MIN_RMS = 180;
export const AUTO_ADAPT_MARGIN = 0.15;
export const AUTO_ADAPT_ANCHOR_MIN_SIM = 0.45;
export const AUTO_ADAPT_MERGE_SIM = 0.85;
export const AUTO_ADAPT_EMA_ALPHA = 0.05;
export const AUTO_ADAPT_COOLDOWN_MS = 30_000;

export function l2Norm(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  return Number.isFinite(norm) && norm > 0 ? vec.map((v) => v / norm) : vec.map(() => 0);
}

export function dotCosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number(a[i]);
    const vb = Number(b[i]);
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na <= 0 || nb <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb))));
}

/**
 * Estimate audio duration in ms from a PCM16 or RIFF/WAVE buffer.
 */
export function estimateAudioDurationMs(pcm16Buffer, sampleRate = 16000) {
  if (!pcm16Buffer || (!Buffer.isBuffer(pcm16Buffer) && !(pcm16Buffer instanceof Uint8Array))) return 0;
  const buf = Buffer.isBuffer(pcm16Buffer) ? pcm16Buffer : Buffer.from(pcm16Buffer);
  const isWav = buf.length >= 44
    && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45;
  const pcmBytes = isWav ? Math.max(0, buf.length - 44) : buf.length;
  const sr = Math.max(8000, Math.min(48000, Number(sampleRate) || 16000));
  return Math.round((pcmBytes / 2 / sr) * 1000);
}

/**
 * Compute duration-aware effective threshold: short real-speech utterances
 * (<1.5s or <2.5s) naturally yield lower cosine similarity on ERes2Net/x-vector
 * models, so relax by 0.08 / 0.04 (clamped to minFloor). Synthetic tiny buffers
 * (<200ms) keep baseMinScore unchanged.
 */
export function resolveEffectiveMinScore(baseMinScore, durationMs = 0, { minFloor = 0.35 } = {}) {
  const base = Number(baseMinScore);
  if (!Number.isFinite(base)) return minFloor;
  const dur = Number(durationMs) || 0;
  if (dur < MIN_REAL_SPEECH_DURATION_MS || dur >= MEDIUM_UTTERANCE_MS) {
    return Math.round(Math.max(minFloor, base) * 100) / 100;
  }
  const delta = dur < SHORT_UTTERANCE_MS ? 0.08 : 0.04;
  return Math.round(Math.max(minFloor, base - delta) * 100) / 100;
}

/**
 * Normalize a persisted or newly created profile to carry:
 * - `embedding`: unit L2 centroid (backward-compatible)
 * - `anchor`: immutable-by-auto-adapt unit L2 vector from manual enrollments
 * - `prototypes`: up to MAX_PROTOTYPES_PER_PROFILE sub-centers
 * - `autoSamples`: count of unsupervised self-learned updates
 */
export function normalizeAdaptiveProfile(raw) {
  const baseEmb = l2Norm((Array.isArray(raw?.embedding) ? raw.embedding : []).map(Number));
  const samples = Math.max(1, Math.floor(Number(raw?.samples) || 1));
  const anchorRaw = Array.isArray(raw?.anchor) && raw.anchor.length === baseEmb.length
    ? l2Norm(raw.anchor.map(Number))
    : baseEmb;
  let prototypes = [];
  if (Array.isArray(raw?.prototypes) && raw.prototypes.length > 0) {
    prototypes = raw.prototypes
      .filter((pt) => pt && Array.isArray(pt.embedding) && pt.embedding.length === baseEmb.length)
      .slice(0, MAX_PROTOTYPES_PER_PROFILE)
      .map((pt) => ({
        embedding: l2Norm(pt.embedding.map(Number)),
        samples: Math.max(1, Math.floor(Number(pt.samples) || 1)),
        ...(pt.auto ? { auto: true } : {}),
      }));
  }
  if (prototypes.length === 0 && baseEmb.length > 0) {
    prototypes = [{ embedding: baseEmb, samples }];
  }
  const autoSamples = Math.max(0, Math.floor(Number(raw?.autoSamples) || 0));
  return {
    id: raw.id,
    name: raw.name,
    boundMemberId: raw.boundMemberId === 'owner' ? 'owner' : '',
    embedding: baseEmb,
    anchor: anchorRaw,
    prototypes,
    samples,
    autoSamples,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

export function recomputeProfileCentroid(prototypes, fallbackEmb) {
  if (!Array.isArray(prototypes) || prototypes.length === 0) return fallbackEmb;
  const dim = prototypes[0].embedding.length;
  const acc = new Array(dim).fill(0);
  let totalWeight = 0;
  for (const pt of prototypes) {
    if (!Array.isArray(pt.embedding) || pt.embedding.length !== dim) continue;
    const w = Math.max(1, Number(pt.samples) || 1);
    totalWeight += w;
    for (let i = 0; i < dim; i += 1) acc[i] += pt.embedding[i] * w;
  }
  if (totalWeight <= 0) return fallbackEmb;
  return l2Norm(acc.map((v) => v / totalWeight));
}

/**
 * Score a query embedding against a profile using Top-1 max cosine similarity
 * across all its sub-center prototypes (falling back to centroid embedding).
 */
export function scoreProfilePrototypes(queryEmb, profile) {
  const protos = Array.isArray(profile?.prototypes) && profile.prototypes.length > 0
    ? profile.prototypes
    : (Array.isArray(profile?.embedding) ? [{ embedding: profile.embedding }] : []);
  let best = -1;
  let bestIdx = -1;
  for (let i = 0; i < protos.length; i += 1) {
    const sim = dotCosine(queryEmb, protos[i].embedding);
    if (sim > best) {
      best = sim;
      bestIdx = i;
    }
  }
  return { score: Number.isFinite(best) && bestIdx >= 0 ? best : 0, bestProtoIdx: bestIdx };
}

/**
 * Incorporate an explicit manual enrollment sample into a profile:
 * updates both the anti-drift `anchor` and the multi-prototype sub-centers.
 */
export function applyManualEnrollmentSample(profile, newUnitEmb) {
  const sameDim = Array.isArray(profile.embedding) && profile.embedding.length === newUnitEmb.length;
  if (!sameDim) {
    return {
      ...profile,
      embedding: newUnitEmb,
      anchor: newUnitEmb,
      prototypes: [{ embedding: newUnitEmb, samples: 1 }],
      samples: 1,
      autoSamples: 0,
    };
  }
  const prevManual = Math.max(1, Math.floor(Number(profile.samples) || 1));
  const nextManual = prevManual + 1;
  const prevAnchor = Array.isArray(profile.anchor) && profile.anchor.length === newUnitEmb.length
    ? profile.anchor
    : profile.embedding;
  const nextAnchor = l2Norm(prevAnchor.map((v, i) => (v * prevManual + newUnitEmb[i]) / nextManual));

  const prototypes = (Array.isArray(profile.prototypes) && profile.prototypes.length > 0
    ? profile.prototypes.map((pt) => ({ ...pt, embedding: pt.embedding.slice() }))
    : [{ embedding: profile.embedding.slice(), samples: prevManual }]);

  const { score: closestSim, bestProtoIdx } = scoreProfilePrototypes(newUnitEmb, { prototypes });
  if (closestSim < AUTO_ADAPT_MERGE_SIM && prototypes.length < MAX_PROTOTYPES_PER_PROFILE) {
    prototypes.push({ embedding: newUnitEmb, samples: 1 });
  } else if (bestProtoIdx >= 0) {
    const target = prototypes[bestProtoIdx];
    const w = Math.max(1, Math.floor(Number(target.samples) || 1));
    target.embedding = l2Norm(target.embedding.map((v, i) => (v * w + newUnitEmb[i]) / (w + 1)));
    target.samples = w + 1;
    delete target.auto;
  }

  return {
    ...profile,
    anchor: nextAnchor,
    prototypes,
    embedding: recomputeProfileCentroid(prototypes, nextAnchor),
    samples: nextManual,
  };
}

/**
 * Unsupervised high-confidence online self-learning with anti-drift anchor guard.
 * Never mutates `profile.anchor`. Returns `{ adapted: boolean, mode?: 'ema'|'new_prototype' }`.
 */
export function tryAdaptiveSelfEnroll(profile, queryUnitEmb, {
  bestScore = 0,
  secondBestScore = -1,
  profileCount = 1,
  effectiveMinScore = 0.48,
  durationMs = 0,
  rms = 0,
  backend = 'sherpa-onnx',
  lastAdaptedAtMs = 0,
  nowMs = Date.now(),
} = {}) {
  if (!profile || !Array.isArray(queryUnitEmb) || queryUnitEmb.length === 0) return { adapted: false };
  if (durationMs < AUTO_ADAPT_MIN_DURATION_MS || rms < AUTO_ADAPT_MIN_RMS) return { adapted: false };
  if (lastAdaptedAtMs > 0 && nowMs - lastAdaptedAtMs < AUTO_ADAPT_COOLDOWN_MS) return { adapted: false };

  const minAutoFloor = String(backend).toLowerCase().includes('onnx') ? 0.58 : 0.80;
  const requiredHighScore = Math.max(minAutoFloor, effectiveMinScore + 0.10);
  if (bestScore < requiredHighScore) return { adapted: false };
  if (profileCount >= 2 && (bestScore - secondBestScore) < AUTO_ADAPT_MARGIN) return { adapted: false };

  const anchor = Array.isArray(profile.anchor) && profile.anchor.length === queryUnitEmb.length
    ? profile.anchor
    : profile.embedding;
  if (dotCosine(queryUnitEmb, anchor) < AUTO_ADAPT_ANCHOR_MIN_SIM) return { adapted: false };

  const prototypes = Array.isArray(profile.prototypes) && profile.prototypes.length > 0
    ? profile.prototypes
    : [{ embedding: profile.embedding.slice(), samples: Math.max(1, Number(profile.samples) || 1) }];

  const { score: closestSim, bestProtoIdx } = scoreProfilePrototypes(queryUnitEmb, { prototypes });
  let mode = 'ema';
  if (closestSim < AUTO_ADAPT_MERGE_SIM && prototypes.length < MAX_PROTOTYPES_PER_PROFILE) {
    prototypes.push({ embedding: queryUnitEmb, samples: 1, auto: true });
    mode = 'new_prototype';
  } else if (bestProtoIdx >= 0) {
    const target = prototypes[bestProtoIdx];
    const alpha = AUTO_ADAPT_EMA_ALPHA;
    target.embedding = l2Norm(target.embedding.map((v, i) => v * (1 - alpha) + queryUnitEmb[i] * alpha));
    target.samples = Math.min(200, (Math.floor(Number(target.samples) || 1) + 1));
  } else {
    return { adapted: false };
  }

  profile.prototypes = prototypes;
  profile.embedding = recomputeProfileCentroid(prototypes, profile.embedding);
  profile.autoSamples = Math.max(0, Math.floor(Number(profile.autoSamples) || 0)) + 1;
  profile.updatedAt = new Date(nowMs).toISOString();
  return { adapted: true, mode, prototypeCount: prototypes.length, autoSamples: profile.autoSamples };
}

/**
 * Evaluate 15s session-sticky follow-up match for short utterances right after
 * a confirmed speaker turn, preventing false drops on "好的 / 继续 / 大声点".
 */
export function evaluateStickyFallback({
  stickyRecord = null,
  bestProfile = null,
  bestScore = 0,
  secondBestScore = -1,
  effectiveMinScore = 0.48,
  durationMs = 0,
  rms = 0,
  minRms = 120,
  nowMs = Date.now(),
} = {}) {
  if (!stickyRecord || !bestProfile || rms < minRms) return { matched: false };
  if (nowMs - stickyRecord.atMs > STICKY_WINDOW_MS) return { matched: false };
  if (durationMs < MIN_REAL_SPEECH_DURATION_MS || durationMs > MEDIUM_UTTERANCE_MS) return { matched: false };
  if (bestProfile.id !== stickyRecord.id && bestProfile.name !== stickyRecord.name) return { matched: false };

  const stickyFloor = durationMs <= SHORT_UTTERANCE_MS
    ? Math.max(0.30, effectiveMinScore - 0.12)
    : Math.max(0.34, effectiveMinScore - 0.08);
  if (bestScore < stickyFloor) return { matched: false };
  if (secondBestScore >= 0 && (bestScore - secondBestScore) < 0.03) return { matched: false };
  return { matched: true, speakerName: bestProfile.name, reason: 'sticky_followup', sticky: true };
}
