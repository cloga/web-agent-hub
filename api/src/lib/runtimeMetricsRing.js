'use strict';

const crypto = require('node:crypto');
const { UPGRADE_STAGES, UPGRADE_OUTCOMES, UPGRADE_ERROR_CODES, sanitizeUpgradeHealth } = require('./upgradeHealth');

const LATENCY_BUCKETS_MS = Object.freeze([50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]);
const BUCKET_COUNT = LATENCY_BUCKETS_MS.length + 1;
const RING_1M_CAPACITY = 1440; // 24h at 1-minute resolution
const RING_5M_CAPACITY = 2016; // 7d at 5-minute resolution
const MINUTE_MS = 60_000;
const FIVE_MINUTES_MS = 5 * MINUTE_MS;
const MAX_TRACKED_HOST_DELTAS = 512;
const MAX_TRANSITION_SERIES = 2048;

const ALLOWED_ADAPTERS = new Set(['copilot-cli', 'dsh', 'stackchan', 'camera', 'unknown']);
const STAGE_SET = new Set(UPGRADE_STAGES);
const OUTCOME_SET = new Set(UPGRADE_OUTCOMES);
const ERROR_CODE_SET = new Set(UPGRADE_ERROR_CODES);

function normalizeAdapterLabel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'stackchan-gateway') return 'stackchan';
  return ALLOWED_ADAPTERS.has(s) ? s : 'unknown';
}

function createHistogram() {
  return {
    buckets: new Array(BUCKET_COUNT).fill(0),
    count: 0,
    sumMs: 0,
  };
}

function observeHistogram(hist, valueMs) {
  const n = Number(valueMs);
  if (!Number.isFinite(n) || n < 0) return;
  const clamped = Math.min(3_600_000, n);
  let idx = LATENCY_BUCKETS_MS.length;
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
    if (clamped <= LATENCY_BUCKETS_MS[i]) {
      idx = i;
      break;
    }
  }
  hist.buckets[idx] += 1;
  hist.count += 1;
  hist.sumMs += Math.round(clamped);
}

function addHistogram(target, delta) {
  if (!delta || !Array.isArray(delta.buckets) || delta.buckets.length !== BUCKET_COUNT) return;
  for (let i = 0; i < BUCKET_COUNT; i += 1) {
    target.buckets[i] += delta.buckets[i];
  }
  target.count += delta.count;
  target.sumMs += delta.sumMs;
}

function estimateQuantileMs(buckets, count, q) {
  if (!count || count <= 0) return null;
  const rank = Math.ceil(count * q);
  let acc = 0;
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
    acc += buckets[i];
    if (acc >= rank) return LATENCY_BUCKETS_MS[i];
  }
  return LATENCY_BUCKETS_MS[LATENCY_BUCKETS_MS.length - 1];
}

function snapshotHistogram(hist) {
  const buckets = hist.buckets.slice();
  return {
    bucketsMs: LATENCY_BUCKETS_MS,
    buckets,
    count: hist.count,
    sumMs: hist.sumMs,
    p50Ms: estimateQuantileMs(buckets, hist.count, 0.5),
    p95Ms: estimateQuantileMs(buckets, hist.count, 0.95),
  };
}

function sanitizeHistogram(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.buckets) || raw.buckets.length !== BUCKET_COUNT) return null;
  const buckets = [];
  let sumBuckets = 0;
  for (let i = 0; i < BUCKET_COUNT; i += 1) {
    const v = Number(raw.buckets[i]);
    if (!Number.isSafeInteger(v) || v < 0) return null;
    buckets.push(v);
    sumBuckets += v;
  }
  const rawSum = Number(raw.sumMs);
  const sumMs = Number.isFinite(rawSum) && rawSum >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(rawSum)) : 0;
  return {
    bucketsMs: LATENCY_BUCKETS_MS,
    buckets,
    count: sumBuckets,
    sumMs,
    p50Ms: estimateQuantileMs(buckets, sumBuckets, 0.5),
    p95Ms: estimateQuantileMs(buckets, sumBuckets, 0.95),
  };
}

function diffHistogram(next, prev) {
  if (!next) return null;
  if (!prev || next.count < prev.count) {
    return { buckets: next.buckets.slice(), count: next.count, sumMs: next.sumMs };
  }
  const buckets = new Array(BUCKET_COUNT).fill(0);
  let count = 0;
  for (let i = 0; i < BUCKET_COUNT; i += 1) {
    const d = next.buckets[i] - prev.buckets[i];
    if (d < 0) {
      return { buckets: next.buckets.slice(), count: next.count, sumMs: next.sumMs };
    }
    buckets[i] = d;
    count += d;
  }
  const sumMs = Math.max(0, next.sumMs - prev.sumMs);
  return count > 0 ? { buckets, count, sumMs } : null;
}

function sanitizeTransportMetrics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const wopened = sanitizeHistogram(raw.wopened);
  const firstDown = sanitizeHistogram(raw.firstDown);
  if (!wopened && !firstDown) return null;
  const bootId = typeof raw.bootId === 'string' && /^[a-zA-Z0-9._-]{1,48}$/.test(raw.bootId.trim())
    ? raw.bootId.trim()
    : '';
  const nonNeg = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  return {
    ...(bootId ? { bootId } : {}),
    ...(wopened ? { wopened } : {}),
    ...(firstDown ? { firstDown } : {}),
    wsOpenedCount: nonNeg(raw.wsOpenedCount),
    wsReconnectCount: nonNeg(raw.wsReconnectCount),
    window1mPoints: nonNeg(raw.window1mPoints),
    window5mPoints: nonNeg(raw.window5mPoints),
  };
}

function createRing(capacity, stepMs) {
  const slots = new Array(capacity).fill(null);

  function ensureSlot(nowMs) {
    const epoch = Math.floor(nowMs / stepMs);
    const idx = ((epoch % capacity) + capacity) % capacity;
    let slot = slots[idx];
    if (!slot || slot.epoch !== epoch) {
      slot = {
        epoch,
        at: new Date(epoch * stepMs).toISOString(),
        heartbeats: 0,
        wsReconnects: 0,
        upgradeTransitions: 0,
        wopened: createHistogram(),
        firstDown: createHistogram(),
      };
      slots[idx] = slot;
    }
    return slot;
  }

  function snapshot(nowMs) {
    const currentEpoch = Math.floor(nowMs / stepMs);
    const minEpoch = currentEpoch - capacity + 1;
    const points = [];
    for (let i = 0; i < capacity; i += 1) {
      const s = slots[i];
      if (!s || s.epoch < minEpoch || s.epoch > currentEpoch) continue;
      points.push({
        at: s.at,
        heartbeats: s.heartbeats,
        wsReconnects: s.wsReconnects,
        upgradeTransitions: s.upgradeTransitions,
        wopenedCount: s.wopened.count,
        wopenedP95Ms: estimateQuantileMs(s.wopened.buckets, s.wopened.count, 0.95),
        firstDownCount: s.firstDown.count,
        firstDownP95Ms: estimateQuantileMs(s.firstDown.buckets, s.firstDown.count, 0.95),
      });
    }
    points.sort((a, b) => a.at.localeCompare(b.at));
    return { capacity, stepMs, points };
  }

  return { ensureSlot, snapshot };
}

function createRuntimeMetricsRing({ startedAtMs = Date.now() } = {}) {
  const ring1m = createRing(RING_1M_CAPACITY, MINUTE_MS);
  const ring5m = createRing(RING_5M_CAPACITY, FIVE_MINUTES_MS);
  const totalWopened = createHistogram();
  const totalFirstDown = createHistogram();
  const upgradeTransitions = new Map();
  const hostStateByHash = new Map();
  const totals = { heartbeats: 0, wsReconnects: 0, upgradeTransitions: 0 };

  function rememberHostKey(hostId) {
    if (!hostId) return null;
    const key = crypto.createHash('sha256').update(String(hostId)).digest('hex').slice(0, 24);
    if (!hostStateByHash.has(key) && hostStateByHash.size >= MAX_TRACKED_HOST_DELTAS) {
      const oldest = hostStateByHash.keys().next().value;
      if (oldest) hostStateByHash.delete(oldest);
    }
    return key;
  }

  function applyHistogramDelta(targetType, delta, nowMs) {
    if (!delta || delta.count <= 0) return;
    const s1 = ring1m.ensureSlot(nowMs);
    const s5 = ring5m.ensureSlot(nowMs);
    if (targetType === 'wopened') {
      addHistogram(totalWopened, delta);
      addHistogram(s1.wopened, delta);
      addHistogram(s5.wopened, delta);
    } else {
      addHistogram(totalFirstDown, delta);
      addHistogram(s1.firstDown, delta);
      addHistogram(s5.firstDown, delta);
    }
  }

  function recordUpgradeTransition({ adapterType, stage, outcome, errorCode, nowMs = Date.now() } = {}) {
    if (!STAGE_SET.has(stage) || !OUTCOME_SET.has(outcome)) return;
    const adapter = normalizeAdapterLabel(adapterType);
    const code = ERROR_CODE_SET.has(String(errorCode || '').toUpperCase())
      ? String(errorCode).toUpperCase()
      : 'NONE';
    const key = `${adapter}|${stage}|${outcome}|${code}`;
    if (!upgradeTransitions.has(key) && upgradeTransitions.size >= MAX_TRANSITION_SERIES) return;
    upgradeTransitions.set(key, (upgradeTransitions.get(key) || 0) + 1);
    totals.upgradeTransitions += 1;
    ring1m.ensureSlot(nowMs).upgradeTransitions += 1;
    ring5m.ensureSlot(nowMs).upgradeTransitions += 1;
  }

  function recordHeartbeat({
    hostId = '',
    adapterType = 'unknown',
    nowMs = Date.now(),
    wopenedMs = [],
    firstDownMs = [],
    transportMetrics = null,
    upgradeHealth = null,
  } = {}) {
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    totals.heartbeats += 1;
    const s1 = ring1m.ensureSlot(ts);
    const s5 = ring5m.ensureSlot(ts);
    s1.heartbeats += 1;
    s5.heartbeats += 1;

    for (const ms of Array.isArray(wopenedMs) ? wopenedMs : []) {
      observeHistogram(totalWopened, ms);
      observeHistogram(s1.wopened, ms);
      observeHistogram(s5.wopened, ms);
    }
    for (const ms of Array.isArray(firstDownMs) ? firstDownMs : []) {
      observeHistogram(totalFirstDown, ms);
      observeHistogram(s1.firstDown, ms);
      observeHistogram(s5.firstDown, ms);
    }

    const hostKey = rememberHostKey(hostId);
    const prevHost = hostKey ? hostStateByHash.get(hostKey) : null;
    const nextHost = prevHost ? { ...prevHost } : {};

    const cleanTransport = sanitizeTransportMetrics(transportMetrics);
    if (cleanTransport) {
      const sameBoot = Boolean(prevHost) && (prevHost.bootId || '') === (cleanTransport.bootId || '');
      const prevW = sameBoot ? prevHost.wopened : null;
      const prevF = sameBoot ? prevHost.firstDown : null;
      const wDelta = diffHistogram(cleanTransport.wopened, prevW);
      const fDelta = diffHistogram(cleanTransport.firstDown, prevF);
      applyHistogramDelta('wopened', wDelta, ts);
      applyHistogramDelta('firstDown', fDelta, ts);
      const prevReconn = sameBoot ? (prevHost.wsReconnectCount || 0) : 0;
      const reconnDelta = cleanTransport.wsReconnectCount >= prevReconn
        ? cleanTransport.wsReconnectCount - prevReconn
        : cleanTransport.wsReconnectCount;
      if (reconnDelta > 0) {
        totals.wsReconnects += reconnDelta;
        s1.wsReconnects += reconnDelta;
        s5.wsReconnects += reconnDelta;
      }
      nextHost.bootId = cleanTransport.bootId || '';
      nextHost.wopened = cleanTransport.wopened || null;
      nextHost.firstDown = cleanTransport.firstDown || null;
      nextHost.wsReconnectCount = cleanTransport.wsReconnectCount;
    }

    const cleanUpgrade = sanitizeUpgradeHealth(upgradeHealth);
    if (cleanUpgrade) {
      const transitionSig = `${cleanUpgrade.attemptId || ''}|${cleanUpgrade.stage}|${cleanUpgrade.outcome}|${cleanUpgrade.errorCode || ''}|${cleanUpgrade.updatedAt || ''}`;
      if (!hostKey || prevHost?.lastUpgradeSig !== transitionSig) {
        recordUpgradeTransition({
          adapterType,
          stage: cleanUpgrade.stage,
          outcome: cleanUpgrade.outcome,
          errorCode: cleanUpgrade.errorCode || 'NONE',
          nowMs: ts,
        });
        nextHost.lastUpgradeSig = transitionSig;
      }
    }

    if (hostKey) {
      hostStateByHash.delete(hostKey);
      hostStateByHash.set(hostKey, nextHost);
    }
  }

  function snapshot(nowMs = Date.now()) {
    const transitions = [];
    for (const [key, count] of upgradeTransitions.entries()) {
      const [adapter, stage, outcome, errorCode] = key.split('|');
      transitions.push({ adapter, stage, outcome, errorCode, count });
    }
    transitions.sort((a, b) => a.adapter.localeCompare(b.adapter)
      || a.stage.localeCompare(b.stage)
      || a.outcome.localeCompare(b.outcome)
      || a.errorCode.localeCompare(b.errorCode));

    return {
      startedAt: new Date(startedAtMs).toISOString(),
      capturedAt: new Date(nowMs).toISOString(),
      totals: { ...totals },
      histograms: {
        wopened: snapshotHistogram(totalWopened),
        firstDown: snapshotHistogram(totalFirstDown),
      },
      upgradeTransitions: transitions,
      ring1m24h: ring1m.snapshot(nowMs),
      ring5m7d: ring5m.snapshot(nowMs),
    };
  }

  return { recordHeartbeat, recordUpgradeTransition, snapshot };
}

function escapePromLabel(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function emitPrometheusHistogram(lines, metricName, help, hist) {
  lines.push(`# HELP ${metricName} ${help}`);
  lines.push(`# TYPE ${metricName} histogram`);
  const buckets = Array.isArray(hist?.buckets) && hist.buckets.length === BUCKET_COUNT
    ? hist.buckets
    : new Array(BUCKET_COUNT).fill(0);
  let cumulative = 0;
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
    cumulative += buckets[i];
    const leSec = LATENCY_BUCKETS_MS[i] / 1000;
    lines.push(`${metricName}_bucket{le="${leSec}"} ${cumulative}`);
  }
  cumulative += buckets[LATENCY_BUCKETS_MS.length];
  lines.push(`${metricName}_bucket{le="+Inf"} ${cumulative}`);
  const sumSec = Number(((Number(hist?.sumMs) || 0) / 1000).toFixed(6));
  lines.push(`${metricName}_sum ${sumSec}`);
  lines.push(`${metricName}_count ${cumulative}`);
}

function formatPrometheusMetrics({ ringSnapshot, hosts = [], devices = [] } = {}) {
  const lines = [];
  const snap = ringSnapshot || createRuntimeMetricsRing().snapshot();

  emitPrometheusHistogram(
    lines,
    'wah_ws_open_seconds',
    'Host WebSocket negotiate-to-open latency in seconds (zero PII).',
    snap.histograms?.wopened,
  );
  emitPrometheusHistogram(
    lines,
    'wah_ws_first_byte_seconds',
    'Host WebSocket open-to-first-downstream-frame latency in seconds (zero PII).',
    snap.histograms?.firstDown,
  );

  lines.push('# HELP wah_heartbeats_total Total host heartbeats observed by this API process.');
  lines.push('# TYPE wah_heartbeats_total counter');
  lines.push(`wah_heartbeats_total ${Number(snap.totals?.heartbeats) || 0}`);

  lines.push('# HELP wah_ws_reconnects_total Total host WebSocket reconnects observed.');
  lines.push('# TYPE wah_ws_reconnects_total counter');
  lines.push(`wah_ws_reconnects_total ${Number(snap.totals?.wsReconnects) || 0}`);

  lines.push('# HELP wah_ring_samples_retained Active ring buffer time buckets retained in memory.');
  lines.push('# TYPE wah_ring_samples_retained gauge');
  lines.push(`wah_ring_samples_retained{window="1m_24h"} ${snap.ring1m24h?.points?.length || 0}`);
  lines.push(`wah_ring_samples_retained{window="5m_7d"} ${snap.ring5m7d?.points?.length || 0}`);

  lines.push('# HELP wah_upgrade_stage_transitions_total Staged upgrade health transitions by adapter, stage, outcome, and error code.');
  lines.push('# TYPE wah_upgrade_stage_transitions_total counter');
  for (const row of Array.isArray(snap.upgradeTransitions) ? snap.upgradeTransitions : []) {
    const adapter = normalizeAdapterLabel(row.adapter);
    const stage = STAGE_SET.has(row.stage) ? row.stage : null;
    const outcome = OUTCOME_SET.has(row.outcome) ? row.outcome : null;
    const code = ERROR_CODE_SET.has(row.errorCode) ? row.errorCode : 'NONE';
    if (!stage || !outcome) continue;
    lines.push(
      `wah_upgrade_stage_transitions_total{adapter="${escapePromLabel(adapter)}",stage="${stage}",outcome="${outcome}",error_code="${code}"} ${Number(row.count) || 0}`,
    );
  }

  const onlineByAdapter = new Map();
  const totalByAdapter = new Map();
  const upgradeStageCounts = new Map();
  for (const host of Array.isArray(hosts) ? hosts : []) {
    const adapter = normalizeAdapterLabel(host?.adapterType);
    totalByAdapter.set(adapter, (totalByAdapter.get(adapter) || 0) + 1);
    if (host?.online) onlineByAdapter.set(adapter, (onlineByAdapter.get(adapter) || 0) + 1);
    const uh = sanitizeUpgradeHealth(host?.upgradeHealth || host?.updateStatus?.upgradeHealth);
    if (uh) {
      const k = `${adapter}|${uh.stage}|${uh.outcome}`;
      upgradeStageCounts.set(k, (upgradeStageCounts.get(k) || 0) + 1);
    }
  }
  for (const device of Array.isArray(devices) ? devices : []) {
    const uh = sanitizeUpgradeHealth(device?.upgradeHealth || device?.updateStatus?.upgradeHealth);
    if (!uh) continue;
    const adapter = normalizeAdapterLabel(device?.adapterType);
    const k = `${adapter}|${uh.stage}|${uh.outcome}`;
    upgradeStageCounts.set(k, (upgradeStageCounts.get(k) || 0) + 1);
  }

  lines.push('# HELP wah_hosts_total Registered hosts by adapter type.');
  lines.push('# TYPE wah_hosts_total gauge');
  for (const [adapter, count] of [...totalByAdapter.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`wah_hosts_total{adapter="${adapter}"} ${count}`);
  }

  lines.push('# HELP wah_hosts_online Currently online hosts by adapter type.');
  lines.push('# TYPE wah_hosts_online gauge');
  for (const [adapter, count] of [...onlineByAdapter.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`wah_hosts_online{adapter="${adapter}"} ${count}`);
  }

  lines.push('# HELP wah_hosts_upgrade_in_stage Hosts currently reporting each upgrade health stage and outcome.');
  lines.push('# TYPE wah_hosts_upgrade_in_stage gauge');
  for (const [key, count] of [...upgradeStageCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [adapter, stage, outcome] = key.split('|');
    lines.push(`wah_hosts_upgrade_in_stage{adapter="${adapter}",stage="${stage}",outcome="${outcome}"} ${count}`);
  }

  return `${lines.join('\n')}\n`;
}

let hubRingSingleton = null;

function getHubRuntimeMetricsRing() {
  if (!hubRingSingleton) hubRingSingleton = createRuntimeMetricsRing();
  return hubRingSingleton;
}

function resetHubRuntimeMetricsRingForTest() {
  hubRingSingleton = null;
}

module.exports = {
  LATENCY_BUCKETS_MS,
  RING_1M_CAPACITY,
  RING_5M_CAPACITY,
  createHistogram,
  observeHistogram,
  snapshotHistogram,
  sanitizeHistogram,
  sanitizeTransportMetrics,
  createRuntimeMetricsRing,
  formatPrometheusMetrics,
  getHubRuntimeMetricsRing,
  resetHubRuntimeMetricsRingForTest,
};
