import { parseAdoGitRepo } from './gitRepo.mjs';

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const TRUSTED_WAIT_KINDS = new Set(['critic', 'ci', 'background_job', 'subagent']);
const IN_FLIGHT_STATUSES = new Set(['queued', 'in_progress', 'waiting']);
const FAILURE_STATUSES = new Set(['failed', 'timed_out', 'cancelled', 'stopped']);

function normalizeFullSha(value) {
  const raw = String(value || '').trim();
  return FULL_SHA_RE.test(raw) ? raw.toLowerCase() : '';
}

function normalizePositiveInt(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}

export function normalizeDeliveryBinding(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const workOrderId = String(raw.workOrderId || '').trim().slice(0, 120);
  const workOrderAppendId = String(raw.workOrderAppendId || '').trim().slice(0, 120);
  const roomId = String(raw.roomId || raw.workOrderRoomId || '').trim().slice(0, 120);
  const sessionId = String(raw.sessionId || '').trim().slice(0, 120);
  const turnId = String(raw.turnId || '').trim().slice(0, 120);
  const rawRepo = String(raw.repo || raw.projectRepo?.repo || '').trim();
  const repo = parseAdoGitRepo(rawRepo)?.repo === rawRepo ? rawRepo : rawRepo.slice(0, 160);
  const prNumber = normalizePositiveInt(raw.prNumber);
  const headSha = normalizeFullSha(raw.headSha || raw.commitSha || '');
  const deliveryKey = String(raw.deliveryKey || '').trim().slice(0, 80);
  const criteriaDigest = String(raw.criteriaDigest || '').trim().slice(0, 64);
  return {
    ...(workOrderId ? { workOrderId } : {}),
    ...(workOrderAppendId ? { workOrderAppendId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(repo ? { repo } : {}),
    ...(prNumber ? { prNumber } : {}),
    ...(headSha ? { headSha } : {}),
    ...(deliveryKey ? { deliveryKey } : {}),
    ...(criteriaDigest ? { criteriaDigest } : {}),
  };
}

export function normalizeLifecycleSource(rawSource) {
  if (!rawSource || typeof rawSource !== 'object') {
    return {
      adapter: '',
      channel: '',
      authoritative: false,
      deliveryBound: false,
      readOnlyScopeVerified: false,
      authoritativeCiSource: false,
      unsupportedReason: 'missing_lifecycle_source',
    };
  }
  return {
    adapter: String(rawSource.adapter || '').trim().slice(0, 40),
    channel: String(rawSource.channel || '').trim().slice(0, 64),
    authoritative: rawSource.authoritative === true,
    deliveryBound: rawSource.deliveryBound === true,
    readOnlyScopeVerified: rawSource.readOnlyScopeVerified === true,
    authoritativeCiSource: rawSource.authoritativeCiSource === true,
    ...(rawSource.unsupportedReason ? { unsupportedReason: String(rawSource.unsupportedReason).trim().slice(0, 80) } : {}),
  };
}

export function validateDeliveryLifecycleEvent(event, expectedBinding = {}) {
  const failClosed = (reason) => ({
    accepted: false,
    fallback: 'fail_closed',
    reason,
  });

  if (!event || typeof event !== 'object') return failClosed('invalid_lifecycle_event');

  const source = normalizeLifecycleSource(event.source);
  if (!source.authoritative || !source.deliveryBound) {
    return failClosed(source.unsupportedReason || 'untrusted_or_display_only_source');
  }

  const kind = String(event.kind || '').trim().toLowerCase();
  if (!TRUSTED_WAIT_KINDS.has(kind)) return failClosed('unsupported_lifecycle_kind');

  const ref = String(event.ref || event.runId || event.jobId || event.checkId || '').trim().slice(0, 120);
  if (!ref) return failClosed('missing_lifecycle_ref');

  const status = String(event.status || '').trim().toLowerCase();
  let phase = '';
  if (IN_FLIGHT_STATUSES.has(status)) phase = 'in_flight';
  else if (status === 'completed' || status === 'success' || status === 'passed') phase = 'has_result';
  else if (FAILURE_STATUSES.has(status)) phase = 'failed_or_timed_out';
  else return failClosed('unsupported_lifecycle_status');

  const expected = normalizeDeliveryBinding(expectedBinding);
  const binding = normalizeDeliveryBinding(event.binding || event.deliveryBinding || {});

  if (!binding.workOrderId && !binding.turnId) {
    return failClosed('missing_delivery_binding');
  }
  if (expected.workOrderId && binding.workOrderId && expected.workOrderId !== binding.workOrderId) {
    return failClosed('work_order_binding_mismatch');
  }
  if (expected.workOrderId && !binding.workOrderId) {
    return failClosed('missing_work_order_binding');
  }
  if (expected.turnId && binding.turnId && expected.turnId !== binding.turnId) {
    return failClosed('turn_binding_mismatch');
  }
  for (const [key, reason] of [['roomId', 'room'], ['sessionId', 'session'], ['workOrderAppendId', 'append']]) {
    if (expected[key] && binding[key] && expected[key] !== binding[key]) {
      return failClosed(`${reason}_binding_mismatch`);
    }
  }
  if (expected.repo && binding.repo && expected.repo.toLowerCase() !== binding.repo.toLowerCase()) {
    return failClosed('repo_binding_mismatch');
  }
  if (expected.prNumber && binding.prNumber && expected.prNumber !== binding.prNumber) {
    return failClosed('pr_binding_mismatch');
  }
  if (expected.headSha && binding.headSha && expected.headSha !== binding.headSha) {
    return failClosed('head_sha_mismatch');
  }

  if (kind === 'critic') {
    if (!source.readOnlyScopeVerified || !binding.headSha) {
      return failClosed('critic_scope_or_sha_unverified');
    }
  }
  if (kind === 'ci') {
    if (!source.authoritativeCiSource || !binding.headSha) {
      return failClosed('ci_source_or_sha_unverified');
    }
  }

  const effectiveBinding = {
    ...expected,
    ...binding,
  };
  const eventId = String(
    event.eventId || `${effectiveBinding.turnId || effectiveBinding.workOrderId}:${kind}:${ref}:${status}`,
  ).trim().slice(0, 120);

  return {
    accepted: true,
    phase,
    kind,
    ref,
    status,
    eventId,
    source: {
      adapter: source.adapter,
      channel: source.channel,
      authoritative: true,
      deliveryBound: true,
      ...(source.readOnlyScopeVerified ? { readOnlyScopeVerified: true } : {}),
      ...(source.authoritativeCiSource ? { authoritativeCiSource: true } : {}),
    },
    deliveryBinding: effectiveBinding,
    backgroundWait: phase === 'in_flight' ? {
      kind,
      ref,
      status,
      eventId,
      source: {
        adapter: source.adapter,
        channel: source.channel,
        authoritative: true,
        deliveryBound: true,
        ...(source.readOnlyScopeVerified ? { readOnlyScopeVerified: true } : {}),
        ...(source.authoritativeCiSource ? { authoritativeCiSource: true } : {}),
      },
      deliveryBinding: effectiveBinding,
    } : null,
    summary: String(event.summary || '').trim().slice(0, 300),
    error: String(event.error || '').trim().slice(0, 400),
  };
}

export function createDeliveryLifecycleTracker({ binding = {}, onPersistWait = null } = {}) {
  const normalizedBinding = normalizeDeliveryBinding(binding);
  const activeWaits = new Map();
  const seenEventIds = new Set();
  const authoritativeFailures = new Map();
  const verifiedResults = new Map();
  const rejectedSources = [];
  let authoritativeEventCount = 0;

  return {
    binding: normalizedBinding,
    hasAuthoritativeEvents() {
      return authoritativeEventCount > 0;
    },
    getSnapshot() {
      return {
        binding: normalizedBinding,
        activeWaitCount: activeWaits.size,
        failureCount: authoritativeFailures.size,
        resultCount: verifiedResults.size,
        rejectedSources: rejectedSources.slice(-10),
      };
    },
    observe(event) {
      const verdict = validateDeliveryLifecycleEvent(event, normalizedBinding);
      if (!verdict.accepted) {
        rejectedSources.push({
          reason: verdict.reason,
          kind: String(event?.kind || ''),
          channel: String(event?.source?.channel || ''),
        });
        return verdict;
      }

      if (seenEventIds.has(verdict.eventId)) {
        return { ...verdict, deduplicated: true };
      }
      seenEventIds.add(verdict.eventId);
      authoritativeEventCount += 1;

      const key = `${verdict.kind}:${verdict.ref}`;
      if (verdict.phase === 'in_flight') {
        activeWaits.set(key, verdict);
        authoritativeFailures.delete(key);
        if (typeof onPersistWait === 'function') {
          const text = verdict.summary || `等待权威后台任务（${verdict.kind}:${verdict.ref}）完成…`;
          Promise.resolve(onPersistWait({
            content: text,
            deliveryState: 'in_flight',
            backgroundWait: verdict.backgroundWait,
            deliveryBinding: verdict.deliveryBinding,
            eventId: verdict.eventId,
          })).catch(() => {});
        }
      } else if (verdict.phase === 'has_result') {
        activeWaits.delete(key);
        authoritativeFailures.delete(key);
        verifiedResults.set(key, {
          kind: verdict.kind,
          ref: verdict.ref,
          status: verdict.status,
          eventId: verdict.eventId,
          source: verdict.source,
          deliveryBinding: verdict.deliveryBinding,
        });
      } else if (verdict.phase === 'failed_or_timed_out') {
        activeWaits.delete(key);
        authoritativeFailures.set(key, verdict);
      }

      return { ...verdict, deduplicated: false };
    },
    buildTerminalDeliveryFields({ failed = false, timedOut = false } = {}) {
      const hasBinding = Object.keys(normalizedBinding).length > 0;
      if (failed || timedOut) {
        return {
          deliveryState: timedOut ? 'timed_out' : 'failed_or_timed_out',
          ...(hasBinding ? { deliveryBinding: normalizedBinding } : {}),
        };
      }
      if (authoritativeFailures.size > 0) {
        const lastFailure = [...authoritativeFailures.values()].at(-1);
        return {
          deliveryState: lastFailure.status === 'timed_out' ? 'timed_out' : 'failed_or_timed_out',
          error: lastFailure.error || `Authoritative background ${lastFailure.kind} (${lastFailure.ref}) ${lastFailure.status}.`,
          eventId: lastFailure.eventId,
          deliveryBinding: lastFailure.deliveryBinding,
        };
      }
      if (activeWaits.size > 0) {
        const latestWait = [...activeWaits.values()].at(-1);
        return {
          deliveryState: 'in_flight',
          backgroundWait: latestWait.backgroundWait,
          deliveryBinding: latestWait.deliveryBinding,
          eventId: latestWait.eventId,
        };
      }
      const results = [...verifiedResults.values()];
      const lastResult = results.at(-1);
      return {
        deliveryState: 'has_result',
        ...(hasBinding ? { deliveryBinding: lastResult?.deliveryBinding || normalizedBinding } : {}),
        ...(lastResult?.eventId ? { eventId: lastResult.eventId } : {}),
        ...(results.length > 0 ? { verifiedLifecycleResults: results.slice(-8) } : {}),
      };
    },
  };
}
