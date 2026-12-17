import { withAbortSignal } from '../../shared/abortable.mjs';
import { sanitizeRelayText } from './sanitize.mjs';

const POLL_MS = 5 * 60_000;
const POST_TURN_MS = 60_000;
const FETCH_TIMEOUT_MS = 25_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

function sdkFailureReason(error) {
  // SDK messages can include credentials or raw response bodies. Log only known diagnostic fragments.
  const message = sanitizeRelayText(error?.message ?? error, 500);
  const reason = message.match(/\b(?:authentication required|not authenticated|no authentication|not signed in|not logged in|unauthorized|forbidden|method not found|not supported|invalid params|connection (?:closed|disposed|lost)|not connected|fetch failed|timed out|runtime exited)\b/i)?.[0];
  const status = message.match(/(?:^|\b(?:HTTP|status(?: code)?)[: ]+)([45]\d\d)\b/i)?.[1];
  const code = error?.code;
  const knownCode = (Number.isInteger(code) && code >= -32768 && code <= -32000)
    || (typeof code === 'string' && /^(?:EACCES|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|ENOTFOUND|ENOENT|EPIPE|ETIMEDOUT)$/.test(code));
  return [reason, status && `HTTP ${status}`, knownCode && `code ${code}`].filter(Boolean).join(', ') || 'unclassified SDK error';
}

function snapshotFromSdk(raw) {
  const quotaSnapshots = {};
  for (const key of ['premium_interactions', 'chat', 'completions']) {
    const bucket = raw?.quotaSnapshots?.[key];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const snapshot = {};
    for (const flag of ['isUnlimitedEntitlement', 'overageAllowedWithExhaustedQuota', 'usageAllowedWithExhaustedQuota']) {
      if (typeof bucket[flag] === 'boolean') snapshot[flag] = bucket[flag];
    }
    const { remainingPercentage, entitlementRequests, usedRequests, resetDate } = bucket;
    if (Number.isFinite(remainingPercentage) && remainingPercentage >= 0 && remainingPercentage <= 100) {
      snapshot.remainingPercentage = remainingPercentage;
    }
    if ((Number.isFinite(entitlementRequests) && entitlementRequests >= 0 && entitlementRequests <= 1e9)
      || (entitlementRequests === -1 && snapshot.isUnlimitedEntitlement === true)) {
      snapshot.entitlementRequests = entitlementRequests;
    }
    if (Number.isFinite(usedRequests) && usedRequests >= 0 && usedRequests <= 1e9) snapshot.usedRequests = usedRequests;
    if (typeof resetDate === 'string' && /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?$/.test(resetDate)
      && resetDate.length <= 35 && Number.isFinite(Date.parse(resetDate))) {
      snapshot.resetDate = resetDate;
    }
    if (Object.keys(snapshot).length) quotaSnapshots[key] = snapshot;
  }
  return Object.keys(quotaSnapshots).length ? { fetchedAt: new Date().toISOString(), quotaSnapshots } : null;
}

export function readCopilotUsageEvent(event) {
  if (event?.agentId || event?.checkpoint) return null;
  const keys = event?.type === 'session.usage_info' ? ['currentTokens', 'tokenLimit']
    : event?.type === 'assistant.usage' ? ['inputTokens', 'outputTokens'] : null;
  if (!keys) return null;
  const usage = {};
  for (const key of keys) {
    const value = event.data?.[key];
    if (Number.isSafeInteger(value) && value >= 0 && value <= 1e9) usage[key] = value;
  }
  return Object.keys(usage).length ? usage : null;
}

export function createCopilotQuotaCollector({ createClient, onAvailable, logger = console }) {
  let latest = null;
  let running = false;
  let closed = false;
  let poll;
  let afterTurnTimer;
  let inFlight;
  let stopping;
  let controller;
  let retryAfterAuth = false;
  let lastAttemptAt = -Infinity;

  function refresh() {
    if (!running || inFlight) return;
    clearTimeout(afterTurnTimer);
    afterTurnTimer = undefined;
    lastAttemptAt = Date.now();
    controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort('timeout'), FETCH_TIMEOUT_MS);
    timeout.unref?.();
    let client;
    let phase = 'create client';
    const warnUnavailable = (reason) => logger.warn(`[copilot-worker] Copilot account quota unavailable (${phase}): ${reason}.`);
    inFlight = withAbortSignal(async () => {
      client = createClient();
      phase = 'start';
      await client.start();
      signal.throwIfAborted();
      phase = 'account.getQuota';
      const account = client.rpc?.account;
      if (typeof account?.getQuota !== 'function') {
        warnUnavailable('RPC not supported by this SDK');
        return;
      }
      const quota = await account.getQuota({});
      signal.throwIfAborted();
      phase = 'snapshot';
      const snapshot = snapshotFromSdk(quota);
      if (!snapshot) {
        warnUnavailable('empty quota snapshot');
        return;
      }
      const becameAvailable = latest === null;
      latest = snapshot;
      if (becameAvailable && onAvailable) {
        void Promise.resolve().then(() => {
          if (!signal.aborted) return onAvailable();
        }).catch((error) => {
          logger.warn(`[copilot-worker] Quota heartbeat request failed: ${sdkFailureReason(error)}.`);
        });
      }
    }, signal).catch((error) => {
      if (!signal.aborted) warnUnavailable(sdkFailureReason(error));
      else if (signal.reason === 'timeout') warnUnavailable(`timed out after ${FETCH_TIMEOUT_MS}ms`);
    }).finally(async () => {
      clearTimeout(timeout);
      // This disposable client owns no turn sessions. Close its connection even if the RPC never replied.
      try {
        if (typeof client?.forceStop === 'function') await client.forceStop();
        else await client?.stop?.();
      } catch (error) {
        logger.warn(`[copilot-worker] Failed to stop the quota SDK client: ${sdkFailureReason(error)}.`);
      } finally {
        inFlight = undefined;
        controller = undefined;
        if (retryAfterAuth) {
          retryAfterAuth = false;
          refresh();
        }
      }
    });
  }

  return {
    getSnapshot: () => latest,
    start() {
      if (running || closed) return;
      running = true;
      refresh();
      poll = setInterval(refresh, POLL_MS);
      poll.unref?.();
    },
    afterTurn() {
      if (!running || afterTurnTimer) return;
      const delay = lastAttemptAt + POST_TURN_MS - Date.now();
      if (delay <= 0) refresh();
      else {
        afterTurnTimer = setTimeout(() => {
          afterTurnTimer = undefined;
          refresh();
        }, delay);
        afterTurnTimer.unref?.();
      }
    },
    invalidateAuth(refreshNow = true) {
      latest = null;
      clearTimeout(afterTurnTimer);
      afterTurnTimer = undefined;
      if (inFlight) {
        retryAfterAuth = refreshNow;
        controller.abort('auth_changed');
      } else if (refreshNow) refresh();
    },
    stop() {
      running = false;
      closed = true;
      latest = null;
      retryAfterAuth = false;
      clearInterval(poll);
      clearTimeout(afterTurnTimer);
      controller?.abort('stopped');
      if (!inFlight || stopping) return stopping;
      // Bound the caller's wait without releasing the retiring client's single-flight slot.
      const pending = inFlight;
      const shutdown = new AbortController();
      const timeout = setTimeout(() => shutdown.abort('shutdown_timeout'), SHUTDOWN_TIMEOUT_MS);
      timeout.unref?.();
      stopping = withAbortSignal(() => pending, shutdown.signal).catch((error) => {
        if (!shutdown.signal.aborted) throw error;
        logger.warn('[copilot-worker] Timed out waiting for quota SDK shutdown.');
      }).finally(() => clearTimeout(timeout));
      return stopping;
    },
  };
}
