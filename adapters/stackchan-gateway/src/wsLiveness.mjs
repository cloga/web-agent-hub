export const DEFAULT_WS_PING_INTERVAL_MS = 10_000;
export const DEFAULT_WS_MAX_MISSED_PONGS = 3;
export const DEFAULT_INACTIVITY_PROBE_TIMEOUT_MS = 4_000;
export const DEFAULT_INACTIVITY_PROBE_ATTEMPTS = 2;
export const ROLLING_DRAIN_CLOSE_REASON = 'Rolling update drain';

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return value == null || value === '' || !Number.isFinite(parsed) || parsed < min
    ? fallback
    : Math.min(max, Math.floor(parsed));
}

export function normalizeLivenessProbe(timeoutMs, attempts) {
  const timeout = boundedInteger(timeoutMs, DEFAULT_INACTIVITY_PROBE_TIMEOUT_MS, 1, 10_000);
  return {
    timeoutMs: timeout,
    attempts: boundedInteger(attempts, DEFAULT_INACTIVITY_PROBE_ATTEMPTS, 1, 10),
  };
}

export function resolveGatewayLivenessOptions(options = {}, env = process.env) {
  const probe = normalizeLivenessProbe(
    options.inactivityProbeTimeoutMs ?? env.STACKCHAN_INACTIVITY_PROBE_TIMEOUT_MS,
    options.inactivityProbeAttempts ?? env.STACKCHAN_INACTIVITY_PROBE_ATTEMPTS,
  );
  return {
    wsPingIntervalMs: boundedInteger(options.wsPingIntervalMs ?? env.STACKCHAN_WS_PING_INTERVAL_MS, DEFAULT_WS_PING_INTERVAL_MS, 0, 2_147_483_647),
    wsMaxMissedPongs: boundedInteger(options.wsMaxMissedPongs ?? env.STACKCHAN_WS_MAX_MISSED_PONGS, DEFAULT_WS_MAX_MISSED_PONGS, 1, 10),
    inactivityProbeTimeoutMs: probe.timeoutMs,
    inactivityProbeAttempts: probe.attempts,
  };
}

export function startInactivityProbe({ device, vadReason, timeoutMs, attempts, signal, logger }) {
  const conn = device.conn;
  if (vadReason !== 'inactivity' || typeof conn?.probeAlive !== 'function') return null;
  const lastRxAge = () => Number.isFinite(conn.lastRxAtMs) ? Math.max(0, Date.now() - conn.lastRxAtMs) : null;
  if (conn.readyState === 'open' && (lastRxAge() ?? Infinity) <= 1_200) return null;

  const probe = normalizeLivenessProbe(timeoutMs, attempts);
  return conn.probeAlive({ ...probe, signal }).then((alive) => {
    // The WS close handler aborts the turn synchronously on a timeout.
    if (!alive && (!signal.aborted || conn.closeInitiator === 'local_ping_timeout')) {
      const lastPongAgeMs = Number.isFinite(conn.lastPongAtMs) ? Math.max(0, Date.now() - conn.lastPongAtMs) : '-';
      logger?.warn?.(`[stackchan-gateway] Aborting inactivity turn: device ${device.id} failed liveness probe (half-open disconnect)`
        + ` lastRxAgeMs=${lastRxAge() ?? '-'} lastPongAgeMs=${lastPongAgeMs} probeTimeoutMs=${probe.timeoutMs} probeAttempts=${probe.attempts}`);
    }
    return alive;
  });
}
