'use strict';

const { sha256Hex } = require('./auth');
const { withRoomSweepCleanup } = require('./roomSweepDeadline');

const HOUR_MS = 60 * 60_000;
const UNCHANGED_HOURS = [4, 12, 24];

function patrolWakeCooldown(previous, findings, nowMs) {
  // The source-specific findings are flat, stable records; order and duplicates carry no meaning.
  const normalized = findings.map((finding) => JSON.stringify(finding, Object.keys(finding).sort()));
  const fingerprint = sha256Hex(JSON.stringify([...new Set(normalized)].sort()));
  const unchanged = fingerprint === previous?.fingerprint;
  const step = unchanged ? previous.backoffStep : 0;
  const lastWakeAtMs = previous?.lastWakeAtMs;
  // Legacy Chief rows stored the deadline as a number; Lead rows wrapped it in an object.
  const legacyDeadline = typeof previous === 'number' ? previous : previous?.nextWakeAtMs;
  const deadline = Number.isFinite(lastWakeAtMs)
    ? lastWakeAtMs + HOUR_MS * (unchanged ? UNCHANGED_HOURS[step] : 1)
    : legacyDeadline;
  if (nowMs < deadline) return { reason: unchanged ? 'unchanged_cooldown' : 'cooldown' };
  return { reservation: {
    fingerprint, lastWakeAtMs: nowMs, backoffStep: unchanged ? Math.min(step + 1, UNCHANGED_HOURS.length - 1) : 0,
  } };
}

async function releasePatrolWakeCooldown(store, key, reservationId, previous, source) {
  return withRoomSweepCleanup(async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await store.getProtocolProbe(key);
      const held = source ? current?.value?.[source] : current?.value;
      if (held?.reservationId !== reservationId) return;
      let restored = previous ?? null;
      if (source) {
        restored = { ...current.value };
        if (previous === undefined) delete restored[source];
        else restored[source] = previous;
      }
      if (await store.saveProtocolProbe(key, current.etag, restored)) return;
    }
    throw new Error('Patrol wake cooldown release exceeded CAS retries.');
  });
}

module.exports = { patrolWakeCooldown, releasePatrolWakeCooldown };
