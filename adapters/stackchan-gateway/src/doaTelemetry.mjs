/**
 * Zero-blocking per-device rolling dual-mic DOA telemetry store and analytics.
 * Strictly numeric & closed-enum telemetry: zero audio, zero images, zero free-text PII.
 */

export const GAZE_ARBITRATION_MODES = Object.freeze(['doa_then_visual', 'doa_only', 'visual_only']);
export const DEFAULT_GAZE_ARBITRATION_MODE = 'doa_then_visual';
export const DOA_GROUND_TRUTH_LABELS = Object.freeze(['left', 'center', 'right', 'tv_noise', 'family_chat']);
export const DOA_DIRECTION_LABELS = Object.freeze(['left', 'center', 'right']);
export const DOA_TRIGGERS = Object.freeze(['turn', 'probe', 'mark', 'periodic']);
export const DOA_COOLDOWN_MIN_MS = 300;
export const DOA_COOLDOWN_MAX_MS = 30_000;
export const DOA_DEFAULT_COOLDOWN_MS = 2000;

const EFFECTIVE_TURN_DECISIONS = new Set(['replied', 'layer1_cmd']);
const SILENT_TURN_DECISIONS = new Set([
  'silent', 'passive_skip', 'ambient_drop', 'ambient_defer', 'noise_filtered', 'voiceprint_dropped',
]);
const DIRECTION_TARGET_YAW = Object.freeze({ left: -45, center: 0, right: 45 });
const DIRECTION_DEADZONE_DEG = 12;
const DEFAULT_MAX_SAMPLES_PER_DEVICE = 200;

export function normalizeGazeArbitrationMode(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  return GAZE_ARBITRATION_MODES.includes(clean) ? clean : null;
}

export function normalizeGroundTruthLabel(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  return DOA_GROUND_TRUTH_LABELS.includes(clean) ? clean : '';
}

export function toFiniteNum(raw, fallback = null, digits = 0) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (digits > 0) {
    const f = 10 ** digits;
    return Math.round(n * f) / f;
  }
  return Math.round(n);
}

export function classifyDoaDirection(yaw) {
  const n = toFiniteNum(yaw, null, 1);
  if (n === null) return null;
  if (n <= -DIRECTION_DEADZONE_DEG) return 'left';
  if (n >= DIRECTION_DEADZONE_DEG) return 'right';
  return 'center';
}

export function normalizeDoaStatusPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const yaw = toFiniteNum(raw.yaw ?? raw.yaw_deg, null, 0);
  const updates = toFiniteNum(raw.updates, null, 0);
  if (yaw === null && updates === null && raw.enabled === undefined) return null;
  const turns = toFiniteNum(raw.turns, null, 0);
  const noiseFloor = toFiniteNum(raw.noise_floor ?? raw.noiseFloor, null, 0);
  const cooldownMs = toFiniteNum(raw.cooldown_ms ?? raw.cooldownMs, DOA_DEFAULT_COOLDOWN_MS, 0);
  return {
    available: true,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    invert: Boolean(raw.invert),
    cooldownMs: Math.max(DOA_COOLDOWN_MIN_MS, Math.min(DOA_COOLDOWN_MAX_MS, cooldownMs ?? DOA_DEFAULT_COOLDOWN_MS)),
    yaw: yaw ?? 0,
    lag: toFiniteNum(raw.lag ?? raw.lag_samples, 0, 2) ?? 0,
    ildDb: toFiniteNum(raw.ild_db ?? raw.ildDb, 0, 1) ?? 0,
    ncc: toFiniteNum(raw.ncc, 0, 2) ?? 0,
    mic1Rms: toFiniteNum(raw.mic1_rms ?? raw.mic1Rms, 0, 0) ?? 0,
    mic2Rms: toFiniteNum(raw.mic2_rms ?? raw.mic2Rms, 0, 0) ?? 0,
    ...(noiseFloor !== null ? { noiseFloor: Math.max(0, noiseFloor) } : {}),
    updates: Math.max(0, updates ?? 0),
    ...(turns !== null ? { turns: Math.max(0, turns) } : {}),
  };
}

function buildCompactDoaForTrace(doa) {
  if (!doa || typeof doa !== 'object') return null;
  if (!doa.available) return { available: false, ...(doa.reason ? { reason: String(doa.reason).slice(0, 40) } : {}) };
  return {
    available: true,
    enabled: Boolean(doa.enabled),
    invert: Boolean(doa.invert),
    cooldownMs: toFiniteNum(doa.cooldownMs, DOA_DEFAULT_COOLDOWN_MS, 0),
    yaw: toFiniteNum(doa.yaw, 0, 0),
    lag: toFiniteNum(doa.lag, 0, 2),
    ildDb: toFiniteNum(doa.ildDb, 0, 1),
    ncc: toFiniteNum(doa.ncc, 0, 2),
    mic1Rms: toFiniteNum(doa.mic1Rms, 0, 0),
    mic2Rms: toFiniteNum(doa.mic2Rms, 0, 0),
    ...(doa.noiseFloor !== undefined && doa.noiseFloor !== null ? { noiseFloor: toFiniteNum(doa.noiseFloor, 0, 0) } : {}),
    updates: toFiniteNum(doa.updates, 0, 0),
    deltaUpdates: toFiniteNum(doa.deltaUpdates, 0, 0),
    ...(doa.turns !== undefined && doa.turns !== null ? { turns: toFiniteNum(doa.turns, 0, 0) } : {}),
    ...(doa.deltaTurns !== undefined && doa.deltaTurns !== null ? { deltaTurns: toFiniteNum(doa.deltaTurns, 0, 0) } : {}),
    turnTriggered: Boolean(doa.turnTriggered),
  };
}

function buildCompactGazeForTrace({ visual, finalHead, arbitrationMode }) {
  return {
    arbitrationMode: normalizeGazeArbitrationMode(arbitrationMode) || DEFAULT_GAZE_ARBITRATION_MODE,
    visualAttempted: Boolean(visual?.attempted),
    visualFound: Boolean(visual?.found),
    visualYaw: toFiniteNum(visual?.yaw, null, 0),
    visualLatencyMs: toFiniteNum(visual?.latencyMs, null, 0),
    ...(visual?.reason ? { visualReason: String(visual.reason).slice(0, 40) } : {}),
    finalYaw: toFiniteNum(finalHead?.yaw, 0, 0),
    source: String(finalHead?.source || 'state').slice(0, 24),
    visualOverrodeDoa: Boolean(finalHead?.visualOverrodeDoa),
  };
}

function roundRatio(num, den, digits = 3) {
  if (!den || den <= 0) return null;
  const f = 10 ** digits;
  return Math.round((num / den) * f) / f;
}

function roundMean(sum, count, digits = 1) {
  if (!count || count <= 0) return null;
  const f = 10 ** digits;
  return Math.round((sum / count) * f) / f;
}

export function normalizeSampleRecord(raw = {}) {
  const trigger = DOA_TRIGGERS.includes(String(raw.trigger || '')) ? String(raw.trigger) : 'turn';
  const rawDoa = raw.doa && typeof raw.doa === 'object' ? raw.doa : {};
  const available = Boolean(rawDoa.available);
  const deltaUpdates = available ? Math.max(0, toFiniteNum(rawDoa.deltaUpdates, 0, 0) ?? 0) : 0;
  const turns = available ? toFiniteNum(rawDoa.turns, null, 0) : null;
  const deltaTurns = available ? toFiniteNum(rawDoa.deltaTurns, null, 0) : null;
  const noiseFloor = available ? toFiniteNum(rawDoa.noiseFloor ?? rawDoa.noise_floor, null, 0) : null;
  const enabled = available ? Boolean(rawDoa.enabled) : false;
  const turnTriggered = available
    ? (rawDoa.turnTriggered !== undefined ? Boolean(rawDoa.turnTriggered) : (deltaTurns !== null ? deltaTurns > 0 : (deltaUpdates > 0 && enabled)))
    : false;
  const doa = available
    ? {
      available: true,
      enabled,
      invert: Boolean(rawDoa.invert),
      cooldownMs: toFiniteNum(rawDoa.cooldownMs ?? rawDoa.cooldown_ms, DOA_DEFAULT_COOLDOWN_MS, 0),
      yaw: toFiniteNum(rawDoa.yaw, 0, 0),
      lag: toFiniteNum(rawDoa.lag, 0, 2),
      ildDb: toFiniteNum(rawDoa.ildDb ?? rawDoa.ild_db, 0, 1),
      ncc: toFiniteNum(rawDoa.ncc, 0, 2),
      mic1Rms: toFiniteNum(rawDoa.mic1Rms ?? rawDoa.mic1_rms, 0, 0),
      mic2Rms: toFiniteNum(rawDoa.mic2Rms ?? rawDoa.mic2_rms, 0, 0),
      ...(noiseFloor !== null ? { noiseFloor } : {}),
      updates: Math.max(0, toFiniteNum(rawDoa.updates, 0, 0) ?? 0),
      deltaUpdates,
      ...(turns !== null ? { turns } : {}),
      ...(deltaTurns !== null ? { deltaTurns } : {}),
      turnTriggered,
    }
    : { available: false, reason: String(rawDoa.reason || 'unavailable').slice(0, 40) };

  const rawVisual = raw.visual && typeof raw.visual === 'object'
    ? raw.visual
    : (raw.gaze && typeof raw.gaze === 'object'
      ? { attempted: raw.gaze.visualAttempted, found: raw.gaze.visualFound, yaw: raw.gaze.visualYaw, latencyMs: raw.gaze.visualLatencyMs, reason: raw.gaze.visualReason }
      : {});
  const visual = {
    attempted: Boolean(rawVisual.attempted),
    found: Boolean(rawVisual.found),
    yaw: toFiniteNum(rawVisual.yaw, null, 0),
    latencyMs: toFiniteNum(rawVisual.latencyMs, null, 0),
    reason: String(rawVisual.reason || '').slice(0, 40),
  };

  const rawHead = raw.finalHead && typeof raw.finalHead === 'object'
    ? raw.finalHead
    : (raw.gaze && typeof raw.gaze === 'object'
      ? { yaw: raw.gaze.finalYaw, source: raw.gaze.source, visualOverrodeDoa: raw.gaze.visualOverrodeDoa }
      : {});
  const srcClean = String(rawHead.source || 'state').trim().toLowerCase();
  const finalHead = {
    yaw: toFiniteNum(rawHead.yaw, 0, 0),
    source: ['doa', 'visual', 'manual', 'state'].includes(srcClean) ? srcClean : 'state',
    visualOverrodeDoa: Boolean(rawHead.visualOverrodeDoa),
  };

  const groundTruth = normalizeGroundTruthLabel(raw.groundTruth);
  const arbitrationMode = normalizeGazeArbitrationMode(raw.arbitrationMode ?? raw.gaze?.arbitrationMode) || DEFAULT_GAZE_ARBITRATION_MODE;

  return {
    ts: raw.ts ? String(raw.ts) : new Date().toISOString(),
    deviceId: String(raw.deviceId || 'default').slice(0, 80),
    trigger,
    listenState: String(raw.listenState || 'ambient').slice(0, 24),
    turnDecision: String(raw.turnDecision ?? raw.decision ?? '').slice(0, 40),
    ...(groundTruth ? { groundTruth } : {}),
    arbitrationMode,
    doa,
    visual,
    finalHead,
  };
}

function buildDoaRecommendation(m) {
  const reasons = [];
  if (m.availableSamples === 0) {
    return {
      verdict: 'unavailable',
      suggestedArbitrationMode: 'visual_only',
      reasons: ['未观测到可用的固件 DOA 遥测（请确认设备已升级 1.6.2.25+ 并启用 dualMicDoa 补丁）。'],
    };
  }
  if (m.invertSuspected) {
    reasons.push('左/右标注样本呈反向偏转，疑似麦克风极性反转，建议先执行 POST /control/doa {"invert":true} 后复测。');
    return { verdict: 'invert_polarity', suggestedArbitrationMode: 'doa_then_visual', reasons };
  }
  const evalCount = m.turnSamples + m.markSamples;
  if (evalCount < 3) {
    reasons.push(`有效样本不足（当前 ${evalCount} 条），请至少完成左/中/右各 3 次打标及若干静默旁听回合后再做定论。`);
    return { verdict: 'insufficient_data', suggestedArbitrationMode: 'doa_then_visual', reasons };
  }
  const worstFalseRate = Math.max(m.silentFalseTriggerRate ?? -1, m.ambientLabelFalseTriggerRate ?? -1);
  if (worstFalseRate >= 0.35 && (m.silentTurns + m.ambientLabelTotal) >= 2) {
    reasons.push(`静默/旁白回合误触发率偏高（${Math.round(worstFalseRate * 100)}%），建议调大 cooldownMs 或切换 visual_only 降低电视/家人闲聊误转头。`);
  }
  if (m.directionalTotal >= 3 && m.directionalAccuracy !== null && m.directionalAccuracy < 0.6) {
    reasons.push(`左/中/右标注方位准确率偏低（${Math.round(m.directionalAccuracy * 100)}%），建议切至 visual_only 或先核查 invert/声学摆放。`);
    return { verdict: 'prefer_visual', suggestedArbitrationMode: 'visual_only', reasons };
  }
  if (worstFalseRate >= 0.5 && (m.silentTurns + m.ambientLabelTotal) >= 3) {
    return { verdict: 'prefer_visual', suggestedArbitrationMode: 'visual_only', reasons };
  }
  const strongAccuracy = m.directionalTotal >= 3 && m.directionalAccuracy !== null && m.directionalAccuracy >= 0.75;
  const strongVisualAgree = m.visualComparedCount >= 3 && m.visualAgreeRate !== null && m.visualAgreeRate >= 0.75;
  if ((strongAccuracy || strongVisualAgree) && worstFalseRate < 0.25) {
    if (m.visualComparedCount >= 3 && (m.meanAbsDoaVisualDiffDeg ?? 99) <= 10 && m.visualOverrideCount === 0) {
      reasons.push('DOA 方位准确且与视觉角差 <= 10°、静默误触发低，可使用 doa_only 省去抓帧功耗，或保留 doa_then_visual 兜底。');
      return { verdict: 'keep_doa_only', suggestedArbitrationMode: 'doa_only', reasons };
    }
    reasons.push('DOA 瞬时粗转头方向可靠，配合视觉人脸精调（doa_then_visual）可兼顾低延迟与最终对准精度。');
    return { verdict: 'keep_doa_then_visual', suggestedArbitrationMode: 'doa_then_visual', reasons };
  }
  if (reasons.length === 0) {
    reasons.push('当前 DOA 指标处于中等区间，建议保持 doa_then_visual 并补充左/中/右与静默场景样本对比。');
  }
  return { verdict: 'keep_doa_then_visual', suggestedArbitrationMode: 'doa_then_visual', reasons };
}

export function summarizeDoaSamples(samples = []) {
  const list = Array.isArray(samples) ? samples.map(normalizeSampleRecord) : [];
  let turnSamples = 0, probeSamples = 0, markSamples = 0, availableSamples = 0;
  let doaUpdateTurns = 0, doaTriggeredTurns = 0;
  let effectiveTurns = 0, effectiveTurnTriggerCount = 0;
  let silentTurns = 0, silentFalseTriggerCount = 0;
  let visualComparedCount = 0, visualAgreeCount = 0, visualDiffSum = 0, visualOverrideCount = 0, visualComparedOverrideCount = 0;

  const dirStats = {
    left: { total: 0, hits: 0, invertedHits: 0, yawSum: 0, absErrSum: 0 },
    center: { total: 0, hits: 0, yawSum: 0, absErrSum: 0 },
    right: { total: 0, hits: 0, invertedHits: 0, yawSum: 0, absErrSum: 0 },
  };
  const ambientStats = { tv_noise: { total: 0, triggered: 0 }, family_chat: { total: 0, triggered: 0 } };
  const modeCounts = Object.create(null);

  for (const s of list) {
    modeCounts[s.arbitrationMode] = (modeCounts[s.arbitrationMode] || 0) + 1;
    if (s.trigger === 'turn') turnSamples += 1;
    else if (s.trigger === 'probe') probeSamples += 1;
    else if (s.trigger === 'mark') markSamples += 1;
    if (s.finalHead.visualOverrodeDoa) visualOverrideCount += 1;
    if (!s.doa.available) continue;
    availableSamples += 1;

    if (s.trigger === 'turn') {
      if (s.doa.deltaUpdates > 0) doaUpdateTurns += 1;
      if (s.doa.turnTriggered) doaTriggeredTurns += 1;
      if (EFFECTIVE_TURN_DECISIONS.has(s.turnDecision)) {
        effectiveTurns += 1;
        if (s.doa.turnTriggered) effectiveTurnTriggerCount += 1;
      } else if (SILENT_TURN_DECISIONS.has(s.turnDecision)) {
        silentTurns += 1;
        if (s.doa.turnTriggered) silentFalseTriggerCount += 1;
      }
    }

    if (s.visual.found && s.visual.yaw !== null && s.doa.yaw !== null) {
      visualComparedCount += 1;
      if (classifyDoaDirection(s.doa.yaw) === classifyDoaDirection(s.visual.yaw)) visualAgreeCount += 1;
      visualDiffSum += Math.abs(s.doa.yaw - s.visual.yaw);
      if (s.finalHead.visualOverrodeDoa) visualComparedOverrideCount += 1;
    }

    if (s.groundTruth && Object.hasOwn(dirStats, s.groundTruth)) {
      const b = dirStats[s.groundTruth];
      const pred = classifyDoaDirection(s.doa.yaw);
      b.total += 1; b.yawSum += s.doa.yaw; b.absErrSum += Math.abs(s.doa.yaw - DIRECTION_TARGET_YAW[s.groundTruth]);
      if (pred === s.groundTruth) b.hits += 1;
      if (s.groundTruth === 'left' && pred === 'right') b.invertedHits += 1;
      if (s.groundTruth === 'right' && pred === 'left') b.invertedHits += 1;
    } else if (s.groundTruth && Object.hasOwn(ambientStats, s.groundTruth)) {
      const b = ambientStats[s.groundTruth];
      b.total += 1;
      // Only count a genuine DOA trigger during this mark window, never stale yaw retained from prior turns.
      if (s.doa.turnTriggered) b.triggered += 1;
    }
  }

  const directionalTotal = dirStats.left.total + dirStats.center.total + dirStats.right.total;
  const directionalHits = dirStats.left.hits + dirStats.center.hits + dirStats.right.hits;
  const directionalAbsErrSum = dirStats.left.absErrSum + dirStats.center.absErrSum + dirStats.right.absErrSum;
  const directionalAccuracy = roundRatio(directionalHits, directionalTotal);
  const meanAbsErrorDeg = roundMean(directionalAbsErrSum, directionalTotal, 1);
  const lrTotal = dirStats.left.total + dirStats.right.total;
  const lrInverted = dirStats.left.invertedHits + dirStats.right.invertedHits;
  const invertSuspected = lrTotal >= 2 && lrInverted > (dirStats.left.hits + dirStats.right.hits) && (lrInverted / lrTotal) >= 0.6;
  const ambientLabelTotal = ambientStats.tv_noise.total + ambientStats.family_chat.total;
  const ambientLabelFalseTriggers = ambientStats.tv_noise.triggered + ambientStats.family_chat.triggered;
  const ambientLabelFalseTriggerRate = roundRatio(ambientLabelFalseTriggers, ambientLabelTotal);
  const effectiveTurnTriggerRate = roundRatio(effectiveTurnTriggerCount, effectiveTurns);
  const silentFalseTriggerRate = roundRatio(silentFalseTriggerCount, silentTurns);
  const visualAgreeRate = roundRatio(visualAgreeCount, visualComparedCount);
  const meanAbsDoaVisualDiffDeg = roundMean(visualDiffSum, visualComparedCount, 1);
  const visualOverrideRate = roundRatio(visualComparedOverrideCount, visualComparedCount);

  const fmtDir = (d) => ({ total: d.total, hits: d.hits, accuracy: roundRatio(d.hits, d.total), meanYaw: roundMean(d.yawSum, d.total, 1), meanAbsErrorDeg: roundMean(d.absErrSum, d.total, 1) });
  const fmtAmb = (a) => ({ total: a.total, triggered: a.triggered, falseTriggerRate: roundRatio(a.triggered, a.total) });
  const recommendation = buildDoaRecommendation({
    availableSamples, turnSamples, markSamples, directionalTotal, directionalAccuracy, invertSuspected,
    silentTurns, silentFalseTriggerRate, ambientLabelTotal, ambientLabelFalseTriggerRate,
    visualComparedCount, visualAgreeRate, meanAbsDoaVisualDiffDeg, visualOverrideCount,
  });

  return {
    totalSamples: list.length, turnSamples, probeSamples, markSamples, availableSamples,
    doaUpdateTurns, doaTriggeredTurns,
    effectiveTurns, effectiveTurnTriggerCount, effectiveTurnTriggerRate,
    silentTurns, silentFalseTriggerCount, silentFalseTriggerRate,
    groundTruth: {
      total: directionalTotal + ambientLabelTotal,
      directionalTotal, directionalHits, directionalAccuracy, meanAbsErrorDeg, invertSuspected,
      ambientLabelTotal, ambientLabelFalseTriggers, ambientLabelFalseTriggerRate,
      byLabel: {
        left: fmtDir(dirStats.left), center: fmtDir(dirStats.center), right: fmtDir(dirStats.right),
        tv_noise: fmtAmb(ambientStats.tv_noise), family_chat: fmtAmb(ambientStats.family_chat),
      },
    },
    visualComparedCount, visualAgreeCount, visualAgreeRate, meanAbsDoaVisualDiffDeg,
    visualOverrideCount, visualOverrideRate,
    byArbitrationMode: { ...modeCounts },
    recommendation,
  };
}

export function createDoaTelemetryStore({
  maxSamplesPerDevice = DEFAULT_MAX_SAMPLES_PER_DEVICE,
  probeTimeoutMs = 1500,
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const cap = Math.max(10, Math.min(1000, Math.floor(Number(maxSamplesPerDevice) || DEFAULT_MAX_SAMPLES_PER_DEVICE)));
  const perDevice = new Map();
  const deviceQueues = new Map();
  const pendingTasks = new Set();

  const getOrCreate = (deviceId) => {
    const key = String(deviceId || 'default');
    let st = perDevice.get(key);
    if (!st) {
      st = { deviceId: key, samples: [], lastStatus: null, lastUpdates: null, lastTurns: null, knownUnsupported: false, probedAt: '' };
      perDevice.set(key, st);
    }
    return st;
  };

  function enqueueForDevice(deviceId, taskFn) {
    const key = String(deviceId || 'default');
    const prev = deviceQueues.get(key) || Promise.resolve();
    let runPromise;
    runPromise = prev.catch(() => {}).then(taskFn).finally(() => {
      pendingTasks.delete(runPromise);
      if (deviceQueues.get(key) === runPromise) deviceQueues.delete(key);
    });
    pendingTasks.add(runPromise);
    deviceQueues.set(key, runPromise);
    return runPromise;
  }

  function applyDoaStatusToState(st, statusRes, { trigger = 'turn', speakerGaze = null, applyToPose = true } = {}) {
    const nowIso = new Date(nowImpl()).toISOString();
    st.probedAt = nowIso;
    if (!statusRes || !statusRes.available) {
      const reason = String(statusRes?.reason || 'unavailable');
      if (reason === 'unsupported') st.knownUnsupported = true;
      st.lastStatus = { available: false, reason, at: nowIso };
      return { available: false, reason };
    }
    st.knownUnsupported = false;
    const curUpdates = Math.max(0, toFiniteNum(statusRes.updates, 0, 0) ?? 0);
    const hasTurns = statusRes.turns !== undefined && statusRes.turns !== null && Number.isFinite(Number(statusRes.turns));
    const curTurns = hasTurns ? Math.max(0, Math.round(Number(statusRes.turns))) : null;
    const isEvalTrigger = trigger === 'turn' || trigger === 'mark';

    let deltaUpdates = 0;
    if (st.lastUpdates !== null) {
      deltaUpdates = curUpdates >= st.lastUpdates ? (curUpdates - st.lastUpdates) : (isEvalTrigger ? curUpdates : 0);
    }
    let deltaTurns = null;
    if (curTurns !== null) {
      deltaTurns = st.lastTurns !== null ? (curTurns >= st.lastTurns ? (curTurns - st.lastTurns) : (isEvalTrigger ? curTurns : 0)) : 0;
    }
    st.lastUpdates = curUpdates;
    if (curTurns !== null) st.lastTurns = curTurns;

    const turnTriggered = deltaTurns !== null ? deltaTurns > 0 : (deltaUpdates > 0 && Boolean(statusRes.enabled));
    if ((turnTriggered || (trigger === 'probe' && curUpdates > 0)) && statusRes.enabled) {
      speakerGaze?.recordDoaYaw?.(st.deviceId, statusRes.yaw, { at: nowImpl(), turned: turnTriggered, applyToPose });
    }

    const doaObj = {
      available: true,
      enabled: Boolean(statusRes.enabled),
      invert: Boolean(statusRes.invert),
      cooldownMs: toFiniteNum(statusRes.cooldownMs, DOA_DEFAULT_COOLDOWN_MS, 0),
      yaw: toFiniteNum(statusRes.yaw, 0, 0),
      lag: toFiniteNum(statusRes.lag, 0, 2),
      ildDb: toFiniteNum(statusRes.ildDb, 0, 1),
      ncc: toFiniteNum(statusRes.ncc, 0, 2),
      mic1Rms: toFiniteNum(statusRes.mic1Rms, 0, 0),
      mic2Rms: toFiniteNum(statusRes.mic2Rms, 0, 0),
      ...(statusRes.noiseFloor !== undefined && statusRes.noiseFloor !== null ? { noiseFloor: toFiniteNum(statusRes.noiseFloor, 0, 0) } : {}),
      updates: curUpdates,
      deltaUpdates,
      ...(curTurns !== null ? { turns: curTurns, deltaTurns } : {}),
      turnTriggered,
    };
    st.lastStatus = { ...doaObj, at: nowIso };
    return doaObj;
  }

  function pushSample(sample) {
    const normalized = normalizeSampleRecord(sample);
    const st = getOrCreate(normalized.deviceId);
    st.samples.unshift(normalized);
    if (st.samples.length > cap) st.samples.length = cap;
    return normalized;
  }

  function captureGazeSnapshot(speakerGaze, deviceId, { forTurn = false } = {}) {
    if (!speakerGaze) {
      return {
        arbitrationMode: DEFAULT_GAZE_ARBITRATION_MODE,
        visual: { attempted: false, found: false, yaw: null, latencyMs: null, reason: 'no_gaze_ctrl' },
        finalHead: { yaw: 0, source: 'state', visualOverrodeDoa: false },
      };
    }
    const snap = forTurn && typeof speakerGaze.getTurnSnapshot === 'function'
      ? speakerGaze.getTurnSnapshot(deviceId)
      : (typeof speakerGaze.getDeviceTelemetry === 'function' ? speakerGaze.getDeviceTelemetry(deviceId) : null);
    if (snap) return snap;
    const target = typeof speakerGaze.getTarget === 'function' ? speakerGaze.getTarget(deviceId) : { yaw: 0 };
    return {
      arbitrationMode: typeof speakerGaze.getArbitrationMode === 'function' ? speakerGaze.getArbitrationMode() : DEFAULT_GAZE_ARBITRATION_MODE,
      visual: { attempted: false, found: false, yaw: null, latencyMs: null, reason: '' },
      finalHead: { yaw: toFiniteNum(target?.yaw, 0, 0) ?? 0, source: 'state', visualOverrodeDoa: false },
    };
  }

  function canLiveProbeDevice(device, hardwareCtrl, { force = false } = {}) {
    if (!device || device?.conn?.readyState !== 'open' || !device.mcpSupported) return false;
    if (typeof hardwareCtrl?.getDoaStatus !== 'function') return false;
    if (device.mcpTools instanceof Set && !device.mcpTools.has('self.robot.get_doa_status')) return false;
    if (!force) {
      const st = perDevice.get(String(device.id || 'default'));
      if (st?.knownUnsupported && !(device.mcpTools instanceof Set && device.mcpTools.has('self.robot.get_doa_status'))) return false;
    }
    return true;
  }

  function isDeviceDoaActive(deviceOrId) {
    const isObj = Boolean(deviceOrId && typeof deviceOrId === 'object');
    if (isObj && (!deviceOrId.mcpSupported || deviceOrId.conn?.readyState !== 'open')) return false;
    const id = String(isObj ? (deviceOrId.id || '') : (deviceOrId || '')).trim();
    if (!id) return false;
    const st = perDevice.get(id);
    if (st?.lastStatus) return Boolean(st.lastStatus.available && st.lastStatus.enabled);
    if (isObj && deviceOrId.mcpTools instanceof Set) {
      return deviceOrId.mcpTools.has('self.robot.get_doa_status');
    }
    return false;
  }

  async function peekTurnDoaForGaze(device, { hardwareCtrl, timeoutMs = Math.min(probeTimeoutMs, 600) } = {}) {
    if (!canLiveProbeDevice(device, hardwareCtrl, { force: false })) return { active: false };
    const statusRes = await hardwareCtrl.getDoaStatus(device, { timeoutMs }).catch(() => null);
    if (!statusRes || !statusRes.available) return { active: false };
    const st = getOrCreate(device.id);
    const curUpdates = Math.max(0, toFiniteNum(statusRes.updates, 0, 0) ?? 0);
    const hasTurns = statusRes.turns !== undefined && statusRes.turns !== null && Number.isFinite(Number(statusRes.turns));
    const curTurns = hasTurns ? Math.max(0, Math.round(Number(statusRes.turns))) : null;
    const deltaUpdates = st.lastUpdates !== null ? (curUpdates >= st.lastUpdates ? curUpdates - st.lastUpdates : curUpdates) : 0;
    const deltaTurns = curTurns !== null
      ? (st.lastTurns !== null ? (curTurns >= st.lastTurns ? curTurns - st.lastTurns : curTurns) : 0)
      : null;
    const enabled = Boolean(statusRes.enabled);
    const turned = enabled && (deltaTurns !== null ? deltaTurns > 0 : deltaUpdates > 0);
    return {
      active: enabled,
      available: true,
      enabled,
      yaw: toFiniteNum(statusRes.yaw, 0, 0),
      turned,
      deltaUpdates,
      ...(deltaTurns !== null ? { deltaTurns } : {}),
    };
  }

  async function probeDevice(device, {
    hardwareCtrl, speakerGaze = null, trigger = 'probe', groundTruth = '',
    listenState = 'ambient', turnDecision = '', turnTrace = null, force = true, resetBaseline = false, timeoutMs = probeTimeoutMs,
  } = {}) {
    const deviceId = String(device?.id || 'default');
    return enqueueForDevice(deviceId, async () => {
      const st = getOrCreate(deviceId);
      if (resetBaseline) {
        st.lastUpdates = null;
        st.lastTurns = null;
        st.knownUnsupported = false;
      }
      const ts = new Date(nowImpl()).toISOString();
      const statusRes = canLiveProbeDevice(device, hardwareCtrl, { force })
        ? await hardwareCtrl.getDoaStatus(device, { timeoutMs }).catch((err) => ({ ok: false, available: false, reason: 'error', error: err?.message || String(err) }))
        : { ok: false, available: false, reason: !device || device?.conn?.readyState !== 'open' ? 'device_disconnected' : 'unsupported' };
      const doa = applyDoaStatusToState(st, statusRes, { trigger, speakerGaze, applyToPose: trigger !== 'probe' });
      const gazeSnap = captureGazeSnapshot(speakerGaze, deviceId, { forTurn: false });
      const sample = pushSample({
        ts, deviceId, trigger, listenState,
        turnDecision: turnDecision || (trigger === 'mark' ? 'doa_mark' : ''),
        groundTruth, arbitrationMode: gazeSnap.arbitrationMode,
        doa, visual: gazeSnap.visual, finalHead: gazeSnap.finalHead,
      });
      if (trigger === 'mark' && turnTrace && typeof turnTrace.record === 'function') {
        turnTrace.record({
          ts, deviceId, listenState, decision: 'doa_mark', decisionReason: sample.groundTruth || 'mark',
          groundTruth: sample.groundTruth || '',
          doa: buildCompactDoaForTrace(sample.doa),
          gaze: buildCompactGazeForTrace(sample),
        });
      }
      return sample;
    });
  }

  async function probeDeviceOnHello(device, { hardwareCtrl, speakerGaze = null } = {}) {
    if (!device) return null;
    const sample = await probeDevice(device, { hardwareCtrl, speakerGaze, trigger: 'probe', force: true, resetBaseline: true });
    if (sample?.doa?.available && sample.doa.enabled && speakerGaze?.getArbitrationMode?.() === 'visual_only' && typeof hardwareCtrl?.setDoaTracking === 'function') {
      const res = await hardwareCtrl.setDoaTracking(device, { enabled: false, fallbackConfig: sample.doa }).catch(() => null);
      if (res?.ok) updateConfigCache(device.id, res);
    }
    return sample;
  }

  function recordTurnTraceAsync({ device, turnTrace, baseRecord, speakerGaze = null, hardwareCtrl = null, timeoutMs = probeTimeoutMs } = {}) {
    const deviceId = String(device?.id || baseRecord?.deviceId || 'default');
    const ts = baseRecord?.ts ? String(baseRecord.ts) : new Date(nowImpl()).toISOString();
    const gazeSnap = captureGazeSnapshot(speakerGaze, deviceId, { forTurn: true });
    const recordWithTs = { ...baseRecord, ts };

    if (!canLiveProbeDevice(device, hardwareCtrl, { force: false })) {
      const st = getOrCreate(deviceId);
      const reason = !device || device?.conn?.readyState !== 'open' ? 'device_disconnected' : 'unsupported';
      const doa = applyDoaStatusToState(st, { available: false, reason }, { trigger: 'turn', speakerGaze: null });
      const sample = pushSample({
        ts, deviceId, trigger: 'turn', listenState: recordWithTs.listenState || 'ambient',
        turnDecision: recordWithTs.decision || '', arbitrationMode: gazeSnap.arbitrationMode,
        doa, visual: gazeSnap.visual, finalHead: gazeSnap.finalHead,
      });
      return turnTrace?.record?.({ ...recordWithTs, doa: buildCompactDoaForTrace(sample.doa), gaze: buildCompactGazeForTrace(sample) });
    }

    // Strict fire-and-forget: never block voice turn completion or TTFA.
    void enqueueForDevice(deviceId, async () => {
      const st = getOrCreate(deviceId);
      const statusRes = await hardwareCtrl.getDoaStatus(device, { timeoutMs }).catch((err) => ({ ok: false, available: false, reason: 'error', error: err?.message || String(err) }));
      const headOwnedByNonDoa = Boolean(
        gazeSnap.finalHead.visualOverrodeDoa
        || gazeSnap.finalHead.source === 'visual'
        || gazeSnap.finalHead.source === 'manual',
      );
      const doa = applyDoaStatusToState(st, statusRes, { trigger: 'turn', speakerGaze, applyToPose: !headOwnedByNonDoa });
      const finalHead = { ...gazeSnap.finalHead };
      if (doa.available && doa.turnTriggered && !headOwnedByNonDoa) {
        finalHead.yaw = doa.yaw;
        finalHead.source = 'doa';
      }
      const sample = pushSample({
        ts, deviceId, trigger: 'turn', listenState: recordWithTs.listenState || 'ambient',
        turnDecision: recordWithTs.decision || '', arbitrationMode: gazeSnap.arbitrationMode,
        doa, visual: gazeSnap.visual, finalHead,
      });
      turnTrace?.record?.({ ...recordWithTs, doa: buildCompactDoaForTrace(sample.doa), gaze: buildCompactGazeForTrace(sample) });
    }).catch((err) => {
      logger?.warn?.(`[doa-telemetry] async turn sample failed: ${err?.message || err}`);
      try { turnTrace?.record?.(recordWithTs); } catch { /* ignore */ }
    });
    return null;
  }

  function updateConfigCache(deviceId, cfg = {}) {
    const st = getOrCreate(deviceId);
    const nowIso = new Date(nowImpl()).toISOString();
    st.knownUnsupported = false;
    st.lastStatus = {
      ...(st.lastStatus?.available ? st.lastStatus : { available: true, yaw: 0, lag: 0, ildDb: 0, ncc: 0, mic1Rms: 0, mic2Rms: 0, updates: st.lastUpdates ?? 0, deltaUpdates: 0, turnTriggered: false }),
      available: true,
      ...(cfg.enabled !== undefined ? { enabled: Boolean(cfg.enabled) } : {}),
      ...(cfg.invert !== undefined ? { invert: Boolean(cfg.invert) } : {}),
      ...(cfg.cooldownMs !== undefined ? { cooldownMs: toFiniteNum(cfg.cooldownMs, DOA_DEFAULT_COOLDOWN_MS, 0) } : {}),
      at: nowIso,
    };
  }

  function collectSamples(deviceId = '') {
    const cleanId = String(deviceId || '').trim();
    if (cleanId) return perDevice.get(cleanId)?.samples || [];
    const all = [];
    for (const st of perDevice.values()) all.push(...st.samples);
    all.sort((a, b) => (a.ts < b.ts ? 1 : (a.ts > b.ts ? -1 : 0)));
    return all;
  }

  function getRecent({ deviceId = '', limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(cap, Math.floor(Number(limit) || 50)));
    return collectSamples(deviceId).slice(0, lim).map((s) => ({ ...s, doa: { ...s.doa }, visual: { ...s.visual }, finalHead: { ...s.finalHead } }));
  }

  function getSummary(deviceId = '') {
    return summarizeDoaSamples(collectSamples(deviceId));
  }

  function getDeviceStates({ devices = null, speakerGaze = null, deviceId = '' } = {}) {
    const cleanId = String(deviceId || '').trim();
    const ids = new Set(
      cleanId
        ? ((perDevice.has(cleanId) || devices?.has?.(cleanId)) ? [cleanId] : [])
        : [...perDevice.keys(), ...(devices ? Array.from(devices.values(), (d) => String(d.id)) : [])],
    );
    const out = [];
    for (const id of ids) {
      const st = perDevice.get(id);
      const liveDev = devices?.get?.(id) || null;
      out.push({
        deviceId: id,
        connected: Boolean(liveDev && liveDev?.conn?.readyState === 'open'),
        firmwareVersion: liveDev?.firmwareVersion || '',
        doa: st?.lastStatus ? { ...st.lastStatus } : { available: false, reason: 'not_probed' },
        gaze: captureGazeSnapshot(speakerGaze, id, { forTurn: false }),
        sampleCount: st ? st.samples.length : 0,
      });
    }
    return out;
  }

  function getHealthSnapshot({ devices = null, speakerGaze = null } = {}) {
    const summary = getSummary();
    return {
      arbitrationMode: speakerGaze?.getArbitrationMode?.() || DEFAULT_GAZE_ARBITRATION_MODE,
      devices: getDeviceStates({ devices, speakerGaze }).map((d) => ({
        deviceId: d.deviceId,
        connected: d.connected,
        available: Boolean(d.doa?.available),
        ...(d.doa?.available
          ? { enabled: d.doa.enabled, invert: d.doa.invert, cooldownMs: d.doa.cooldownMs, yaw: d.doa.yaw, updates: d.doa.updates }
          : { reason: d.doa?.reason || 'not_probed' }),
        finalYaw: d.gaze?.finalHead?.yaw ?? 0,
        source: d.gaze?.finalHead?.source || 'state',
      })),
      summary: {
        totalSamples: summary.totalSamples,
        doaUpdateTurns: summary.doaUpdateTurns,
        effectiveTurnTriggerRate: summary.effectiveTurnTriggerRate,
        silentFalseTriggerRate: summary.silentFalseTriggerRate,
        visualAgreeRate: summary.visualAgreeRate,
        visualOverrideCount: summary.visualOverrideCount,
        verdict: summary.recommendation.verdict,
      },
    };
  }

  function reset(deviceId = '') {
    const cleanId = String(deviceId || '').trim();
    let cleared = 0;
    if (cleanId) {
      const st = perDevice.get(cleanId);
      if (st) { cleared = st.samples.length; st.samples = []; }
      return cleared;
    }
    for (const st of perDevice.values()) { cleared += st.samples.length; st.samples = []; }
    return cleared;
  }

  function clearDevice(deviceId) {
    const st = perDevice.get(String(deviceId || '').trim());
    if (st) { st.lastUpdates = null; st.lastTurns = null; }
  }

  async function flush() {
    while (pendingTasks.size > 0) await Promise.allSettled(Array.from(pendingTasks));
  }

  return {
    record: pushSample, probeDevice, probeDeviceOnHello, peekTurnDoaForGaze, isDeviceDoaActive,
    recordTurnTraceAsync, updateConfigCache,
    getRecent, getSummary, getDeviceStates, getHealthSnapshot, reset, clearDevice, flush,
  };
}
