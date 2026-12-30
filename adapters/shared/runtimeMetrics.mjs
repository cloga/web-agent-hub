import crypto from 'node:crypto';

export const LATENCY_BUCKETS_MS = Object.freeze([50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]);
const BUCKET_COUNT = LATENCY_BUCKETS_MS.length + 1;
export const RING_1M_CAPACITY = 1440;
export const RING_5M_CAPACITY = 2016;
const MINUTE_MS = 60_000;
const FIVE_MINUTES_MS = 5 * MINUTE_MS;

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

function createRing(capacity, stepMs) {
  const slots = new Array(capacity).fill(null);

  function touch(nowMs) {
    const epoch = Math.floor(nowMs / stepMs);
    const idx = ((epoch % capacity) + capacity) % capacity;
    let slot = slots[idx];
    if (!slot || slot.epoch !== epoch) {
      slot = { epoch, wopened: 0, firstDown: 0, reconnects: 0 };
      slots[idx] = slot;
    }
    return slot;
  }

  function countActive(nowMs) {
    const cur = Math.floor(nowMs / stepMs);
    const min = cur - capacity + 1;
    let count = 0;
    for (let i = 0; i < capacity; i += 1) {
      const s = slots[i];
      if (s && s.epoch >= min && s.epoch <= cur) count += 1;
    }
    return count;
  }

  return { touch, countActive };
}

export function createHostRuntimeMetrics({ now = Date.now } = {}) {
  const bootId = `bt_${crypto.randomBytes(6).toString('hex')}`;
  const wopened = createHistogram();
  const firstDown = createHistogram();
  const ring1m = createRing(RING_1M_CAPACITY, MINUTE_MS);
  const ring5m = createRing(RING_5M_CAPACITY, FIVE_MINUTES_MS);
  let wsOpenedCount = 0;
  let wsReconnectCount = 0;

  function recordWsOpen(durationMs, { reconnect = false } = {}) {
    const ts = Number(now());
    wsOpenedCount += 1;
    if (reconnect) wsReconnectCount += 1;
    observeHistogram(wopened, durationMs);
    const s1 = ring1m.touch(ts);
    const s5 = ring5m.touch(ts);
    s1.wopened += 1;
    s5.wopened += 1;
    if (reconnect) {
      s1.reconnects += 1;
      s5.reconnects += 1;
    }
  }

  function recordFirstDown(durationMs) {
    const ts = Number(now());
    observeHistogram(firstDown, durationMs);
    ring1m.touch(ts).firstDown += 1;
    ring5m.touch(ts).firstDown += 1;
  }

  function snapshot() {
    const ts = Number(now());
    return {
      bootId,
      wopened: snapshotHistogram(wopened),
      firstDown: snapshotHistogram(firstDown),
      wsOpenedCount,
      wsReconnectCount,
      window1mPoints: ring1m.countActive(ts),
      window5mPoints: ring5m.countActive(ts),
    };
  }

  return { recordWsOpen, recordFirstDown, snapshot };
}
