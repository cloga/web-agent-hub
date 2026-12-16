'use strict';

const { isHostOnline } = require('./hostCapacity');

// Backstop for hosts that still report a turn after their local watchdog stopped responding.
const STALE_TURN_ACTIVITY_MS = 90 * 60_000;

function normalizeTurnActivity(input, activeTurnIds, now) {
  if (!Array.isArray(input) || !activeTurnIds) return null;
  const rows = new Map();
  for (const sample of input.slice(0, 200)) {
    const { turnId, lastActivityAt, awaitingHuman } = sample || {};
    if (!activeTurnIds.has(turnId) || !Number.isSafeInteger(lastActivityAt)
      || lastActivityAt <= 0 || lastActivityAt > now + 30_000) continue;
    rows.set(turnId, { turnId, lastActivityAt, ...(awaitingHuman === true ? { awaitingHuman } : {}) });
  }
  return [...rows.values()];
}

function isStalledTurnActivity(sample, now) {
  return Number.isSafeInteger(sample?.lastActivityAt) && sample.awaitingHuman !== true
    && now - sample.lastActivityAt >= STALE_TURN_ACTIVITY_MS;
}

function reportedTurnState(host, turnId, now) {
  if (!turnId || !isHostOnline(host, now) || !Array.isArray(host.activeTurnIds)) return 'unknown';
  if (!host.activeTurnIds.includes(turnId)) return host.draining ? 'unknown' : 'absent';
  const sample = host.turnActivity?.find((row) => row.turnId === turnId);
  return isStalledTurnActivity(sample, now) ? 'stalled' : 'active';
}

module.exports = { normalizeTurnActivity, isStalledTurnActivity, reportedTurnState };
