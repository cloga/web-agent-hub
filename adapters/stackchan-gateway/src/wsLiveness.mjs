import { redactLogText } from './logRing.mjs';

export const DEFAULT_WS_PING_INTERVAL_MS = 10_000;
export const DEFAULT_WS_MAX_MISSED_PONGS = 3;
export const DEFAULT_INACTIVITY_PROBE_TIMEOUT_MS = 9_000;
export const DEFAULT_INACTIVITY_PROBE_ATTEMPTS = 3;
export const ROLLING_DRAIN_CLOSE_REASON = 'Rolling update drain';

export function cleanWsLogField(raw, maxLen = 80) {
  const cleaned = redactLogText(String(raw ?? '').replace(/[\r\n\t]+/g, ' '), maxLen).trim();
  return cleaned || '-';
}

function formatAgeMs(value) {
  if (value === null || value === undefined || value === '') return '-';
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? String(Math.round(n)) : '-';
}

export function logDeviceClose(device, ev, logger) {
  const { conn, id } = device;
  const code = ev?.code ?? null;
  const reason = ev?.reason || '';
  const protocolDiag = ev?.protocolDiag;
  const initiator = String(ev?.initiator || conn.closeInitiator || '').trim();
  const errorCode = String(ev?.errorCode || conn.socketErrorCode || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  const line = `[stackchan-gateway] ws close connId=${cleanWsLogField(conn.id, 32)}`
    + ` deviceId=${cleanWsLogField(id, 64)}`
    + ` code=${code ?? '-'}`
    + ` reason=${cleanWsLogField(reason, 80)}`
    + ` initiator=${cleanWsLogField(initiator || 'unknown', 32)}`
    + ` durationMs=${formatAgeMs(ev?.durationMs)}`
    + ` lastRxAgeMs=${formatAgeMs(ev?.lastRxAgeMs)}`
    + ` lastPongAgeMs=${formatAgeMs(ev?.lastPongAgeMs)}`
    + (ev?.probeAttempts === undefined ? '' : ` probeAttempts=${ev.probeAttempts} probeTimeoutMs=${ev.probeTimeoutMs}`)
    + ` errorCode=${errorCode || '-'}`
    + (device.activeTurnAbort ? ' turn=device_disconnected' : '')
    + (protocolDiag
      ? ` diag=hex=${protocolDiag.frameHex} op=${protocolDiag.opcode} fin=${Number(protocolDiag.fin)} mask=${Number(protocolDiag.masked)} len=${protocolDiag.payloadLenByte} buf=${protocolDiag.bufferedBytes}`
      : '');
  if (code === 1002 || protocolDiag || code === 1006 || ['local_ping_timeout', 'tcp_error', 'remote_eof'].includes(initiator)) logger.warn?.(line);
  else logger.info?.(line);
  return { code, reason, initiator: initiator === 'unknown' ? '' : initiator, errorCode, ...(protocolDiag ? { protocolDiag } : {}) };
}

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return value == null || value === '' || !Number.isFinite(parsed) || parsed < min
    ? fallback
    : Math.min(max, Math.floor(parsed));
}

export function normalizeLivenessProbe(timeoutMs, attempts) {
  const timeout = boundedInteger(timeoutMs, DEFAULT_INACTIVITY_PROBE_TIMEOUT_MS, 1, 30_000);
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
