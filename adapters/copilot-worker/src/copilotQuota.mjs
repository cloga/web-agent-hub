import { withAbortSignal } from '../../shared/abortable.mjs';
import { serializeModelList } from './models.mjs';
import { sanitizeRelayText } from './sanitize.mjs';

const POLL_MS = 5 * 60_000;
const POST_TURN_MS = 60_000;
const FETCH_TIMEOUT_MS = 25_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const UNCLASSIFIED_SDK_ERROR = 'unclassified SDK error';

function sdkFailureReason(error) {
  // SDK messages can include credentials or raw response bodies. Log only known diagnostic fragments.
  const message = sanitizeRelayText(error?.message ?? error, 500);
  const reason = message.match(/\b(?:authentication required|not authenticated|no authentication|not signed in|not logged in|unauthorized|forbidden|method not found|not supported|invalid params|connection (?:closed|disposed|lost)|not connected|fetch failed|timed out|runtime exited)\b/i)?.[0];
  const status = message.match(/(?:^|\b(?:HTTP|status(?: code)?)[: ]+)([45]\d\d)\b/i)?.[1];
  const code = error?.code;
  const knownCode = (Number.isInteger(code) && code >= -32768 && code <= -32000)
    || (typeof code === 'string' && /^(?:EACCES|EAI_AGAIN|EBUSY|ECONNREFUSED|ECONNRESET|ENETUNREACH|ENOTFOUND|ENOENT|EPERM|EPIPE|ETIMEDOUT)$/.test(code));
  return [reason, status && `HTTP ${status}`, knownCode && `code ${code}`].filter(Boolean).join(', ') || UNCLASSIFIED_SDK_ERROR;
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
  const data = event.data;
  const usage = {};
  for (const key of keys) {
    const value = data?.[key];
    if (Number.isSafeInteger(value) && value >= 0 && value <= 1e9) usage[key] = value;
  }
  const cached = data?.cachedInputTokens ?? data?.cacheReadTokens ?? data?.cache_read_input_tokens;
  if (Number.isSafeInteger(cached) && cached >= 0 && cached <= 1e9) usage.cachedInputTokens = cached;
  const reasoning = data?.reasoningTokens ?? data?.reasoning_tokens;
  if (Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= 1e9) usage.reasoningTokens = reasoning;
  return Object.keys(usage).length ? usage : null;
}

export function createCopilotQuotaCollector({ createClient, listAccounts, getActiveAccount, onAvailable, logger = console }) {
  let latest = null;
  let latestModels = null;
  let running = false;
  let closed = false;
  let poll;
  let afterTurnTimer;
  let inFlight;
  let stopping;
  let controller;
  let retryAfterAuth = false;
  let lastAttemptAt = -Infinity;
  const opaqueStartupFailures = new Set();

  async function fetchAccountSnapshot(account, startupKey, parentSignal, warnUnavailable, { collectModels = false } = {}) {
    const acctController = new AbortController();
    const onParentAbort = () => acctController.abort(parentSignal.reason);
    if (parentSignal.aborted) acctController.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    const acctTimeout = setTimeout(() => acctController.abort('timeout'), FETCH_TIMEOUT_MS);
    acctTimeout.unref?.();
    const { signal } = acctController;
    let client;
    let phase = 'create client';
    let liveModels = null;
    try {
      return await withAbortSignal(async () => {
        client = createClient(account);
        phase = 'start';
        await client.start();
        signal.throwIfAborted();
        opaqueStartupFailures.delete(startupKey);
        if (collectModels && typeof client.listModels === 'function') {
          try {
            const rawModels = await client.listModels();
            signal.throwIfAborted();
            const serialized = serializeModelList(rawModels, { limit: 50, fallbackToDefault: false });
            if (serialized.length > 0) liveModels = serialized;
          } catch (modelErr) {
            if (!signal.aborted) {
              logger.warn(`[copilot-worker] Copilot live model catalog unavailable: ${sdkFailureReason(modelErr)}.`);
            }
          }
        }
        phase = 'account.getQuota';
        const rpcAccount = client.rpc?.account;
        if (typeof rpcAccount?.getQuota !== 'function') {
          warnUnavailable(phase, 'RPC not supported by this SDK');
          return { snapshot: null, liveModels };
        }
        const quota = await rpcAccount.getQuota({});
        signal.throwIfAborted();
        phase = 'snapshot';
        const snapshot = snapshotFromSdk(quota);
        if (!snapshot) {
          warnUnavailable(phase, 'empty quota snapshot');
          return { snapshot: null, liveModels };
        }
        return { snapshot, liveModels };
      }, signal);
    } catch (error) {
      if (!signal.aborted) {
        const reason = sdkFailureReason(error);
        if (phase === 'start' && reason === UNCLASSIFIED_SDK_ERROR) {
          if (!opaqueStartupFailures.has(startupKey)) {
            opaqueStartupFailures.add(startupKey);
            warnUnavailable(phase, 'optional SDK probe could not start; this does not indicate sign-out');
          }
        } else {
          warnUnavailable(phase, reason);
        }
      } else if (signal.reason === 'timeout') {
        warnUnavailable(phase, `timed out after ${FETCH_TIMEOUT_MS}ms`);
      }
      return { snapshot: null, liveModels };
    } finally {
      clearTimeout(acctTimeout);
      parentSignal.removeEventListener('abort', onParentAbort);
      // This disposable client owns no turn sessions. Close its connection even if the RPC never replied.
      try {
        if (typeof client?.forceStop === 'function') await client.forceStop();
        else await client?.stop?.();
      } catch (error) {
        logger.warn(`[copilot-worker] Failed to stop the quota SDK client: ${sdkFailureReason(error)}.`);
      }
    }
  }

  function refresh() {
    if (!running || inFlight) return;
    clearTimeout(afterTurnTimer);
    afterTurnTimer = undefined;
    lastAttemptAt = Date.now();
    controller = new AbortController();
    const { signal } = controller;
    const activeAcct = typeof getActiveAccount === 'function' ? String(getActiveAccount() || '').trim() : '';
    const rawAccounts = typeof listAccounts === 'function' ? listAccounts() : [];
    const deduped = Array.isArray(rawAccounts)
      ? [...new Set(rawAccounts.map((a) => String(a || '').trim()).filter(Boolean))].slice(0, 6)
      : [];
    const accounts = activeAcct
      ? [...deduped.filter((a) => a.toLowerCase() === activeAcct.toLowerCase()),
        ...deduped.filter((a) => a.toLowerCase() !== activeAcct.toLowerCase())]
      : deduped;
    const startupKey = (account) => (account || activeAcct).toLowerCase();
    const currentKeys = new Set([...accounts, ''].map(startupKey));
    for (const key of opaqueStartupFailures) if (!currentKeys.has(key)) opaqueStartupFailures.delete(key);
    const warnUnavailable = (phase, reason) => logger.warn(`[copilot-worker] Copilot account quota unavailable (${phase}): ${reason}.`);
    inFlight = (async () => {
      const byAccount = {};
      let primary = null;
      let primaryAccount = '';
      let triedPrimary = false;
      let fetchedAny = false;
      let collectedLiveModels = null;
      if (accounts.length > 0) {
        for (const acct of accounts) {
          if (signal.aborted) break;
          const isPrimary = !triedPrimary && (!activeAcct || acct.toLowerCase() === activeAcct.toLowerCase());
          if (isPrimary) triedPrimary = true;
          const result = await fetchAccountSnapshot(acct, startupKey(acct), signal, isPrimary
            ? warnUnavailable
            : (phase, reason) => logger.warn(`[copilot-worker] Copilot quota for @${acct} unavailable (${phase}): ${reason}.`), {
            collectModels: isPrimary,
          });
          if (isPrimary && Array.isArray(result?.liveModels) && result.liveModels.length > 0) {
            collectedLiveModels = result.liveModels;
          }
          const snap = result?.snapshot || null;
          if (snap) {
            fetchedAny = true;
            byAccount[acct] = snap;
            if (isPrimary) {
              primary = snap;
              primaryAccount = acct;
            }
          }
        }
      }
      if (!primary && !triedPrimary && !signal.aborted) {
        const result = await fetchAccountSnapshot('', startupKey(''), signal, warnUnavailable, {
          collectModels: !collectedLiveModels,
        });
        if (!collectedLiveModels && Array.isArray(result?.liveModels) && result.liveModels.length > 0) {
          collectedLiveModels = result.liveModels;
        }
        primary = result?.snapshot || null;
        if (primary) {
          fetchedAny = true;
          if (activeAcct) {
            primaryAccount = activeAcct;
            if (!Object.keys(byAccount).some((k) => k.toLowerCase() === activeAcct.toLowerCase())) {
              byAccount[activeAcct] = primary;
            }
          }
        }
      }
      if (signal.aborted) return;
      let modelsUpdated = false;
      if (Array.isArray(collectedLiveModels) && collectedLiveModels.length > 0) {
        const prevKey = Array.isArray(latestModels?.models) ? latestModels.models.join('\0') : '';
        const nextKey = collectedLiveModels.join('\0');
        modelsUpdated = prevKey !== nextKey;
        latestModels = { models: collectedLiveModels, modelsSource: 'live', fetchedAt: new Date().toISOString() };
      }
      const prevByAccount = latest?.byAccount && typeof latest.byAccount === 'object' ? latest.byAccount : null;
      if (prevByAccount && accounts.length > 0) {
        for (const acct of accounts) {
          if (Object.keys(byAccount).some((k) => k.toLowerCase() === acct.toLowerCase())) continue;
          const prevKey = Object.keys(prevByAccount).find((k) => k.toLowerCase() === acct.toLowerCase());
          if (prevKey && prevByAccount[prevKey]) byAccount[acct] = prevByAccount[prevKey];
        }
      }
      if (!primary && activeAcct) {
        const cachedPrimaryKey = Object.keys(byAccount).find((k) => k.toLowerCase() === activeAcct.toLowerCase());
        if (cachedPrimaryKey) {
          primary = byAccount[cachedPrimaryKey];
          primaryAccount = cachedPrimaryKey;
        }
      }
      const firstEntry = Object.entries(byAccount)[0] || null;
      const fallbackPrimary = primary || firstEntry?.[1] || null;
      const fallbackAccount = primary ? primaryAccount : (firstEntry?.[0] || '');
      let becameAvailable = false;
      if (fallbackPrimary) {
        let shouldUpdateQuota = true;
        if (!fetchedAny && latest) {
          const prevKeys = prevByAccount ? Object.keys(prevByAccount).map((k) => k.toLowerCase()).sort().join('\0') : '';
          const nextKeys = Object.keys(byAccount).map((k) => k.toLowerCase()).sort().join('\0');
          if (prevKeys === nextKeys && (latest.account || '') === fallbackAccount) shouldUpdateQuota = false;
        }
        if (shouldUpdateQuota) {
          const merged = Object.keys(byAccount).length > 0
            ? { ...fallbackPrimary, ...(fallbackAccount ? { account: fallbackAccount } : {}), byAccount }
            : { ...fallbackPrimary, ...(fallbackAccount ? { account: fallbackAccount } : {}) };
          becameAvailable = latest === null;
          latest = merged;
        }
      }
      if ((becameAvailable || modelsUpdated) && onAvailable) {
        void Promise.resolve().then(() => {
          if (!signal.aborted) return onAvailable();
        }).catch((error) => {
          logger.warn(`[copilot-worker] Quota heartbeat request failed: ${sdkFailureReason(error)}.`);
        });
      }
    })().finally(() => {
      inFlight = undefined;
      controller = undefined;
      if (retryAfterAuth) {
        retryAfterAuth = false;
        refresh();
      }
    });
  }

  return {
    getSnapshot: () => latest,
    getModelsSnapshot: () => latestModels,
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
      latestModels = null;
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
      latestModels = null;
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
