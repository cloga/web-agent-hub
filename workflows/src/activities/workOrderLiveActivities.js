import crypto from 'node:crypto';
import {
  buildWorkOrderInstanceId,
  stableStringify,
} from '../lib/workOrderEnvelope.js';

export const LIVE_ACTION_SCHEMA_VERSION = 1;
export const DEFAULT_LIVE_ACTION_TIMEOUT_MS = 15_000;
export const LIVE_ACTION_CALLBACK_PATH = '/api/internal/durable-workflows/action';

export const LIVE_ACTIVITY_NAMES = Object.freeze({
  EXECUTE_LIFECYCLE_ACTION: 'executeLifecycleActionActivity',
  PROBE_LIVE_EVIDENCE: 'probeLiveEvidenceActivity',
  CHECK_LIVE_CI_STATUS: 'checkLiveCiStatusActivity',
  READ_LIVE_GITHUB_MERGE: 'readLiveGitHubMergeActivity',
  VERIFY_LIVE_DEPLOY_PROOF: 'verifyLiveDeployProofActivity',
});

export const LIVE_ACTION_BY_INTENT = Object.freeze({
  DispatchCriticTurn: 'DispatchCriticTurn',
  DispatchReworkTurn: 'DispatchReworkTurn',
  DispatchHostPrMerge: 'DispatchZeroLlmMerge',
  BlockedHandoffUrgentWake: 'ProjectBlockedHandoff',
  SignalFollowupBucket: 'EmitFollowupWake',
});

function normalizeHubOrigin(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function computeLiveActionSignature(unsignedRequest, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    throw new Error('HUB_DURABLE_BRIDGE_SECRET is required to sign durable live action requests.');
  }
  const canonical = stableStringify({
    schemaVersion: unsignedRequest.schemaVersion,
    action: unsignedRequest.action,
    instanceId: unsignedRequest.instanceId,
    roomId: unsignedRequest.roomId,
    workOrderId: unsignedRequest.workOrderId,
    idempotencyKey: unsignedRequest.idempotencyKey,
    emittedAt: unsignedRequest.emittedAt,
    emittedAtMs: unsignedRequest.emittedAtMs,
    payload: unsignedRequest.payload,
  });
  const hex = crypto.createHmac('sha256', cleanSecret).update(canonical, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

export function createSignedLiveActionRequest({
  action,
  roomId,
  workOrderId,
  idempotencyKey,
  payload = {},
  secret,
  nowMs = Date.now(),
}) {
  const cleanAction = String(action || '').trim();
  if (!cleanAction) {
    throw new Error('action is required to sign a durable live action request.');
  }
  const cleanRoomId = String(roomId || '').trim();
  const cleanWorkOrderId = String(workOrderId || '').trim();
  const instanceId = buildWorkOrderInstanceId(cleanRoomId, cleanWorkOrderId);
  const cleanKey = String(idempotencyKey || '').trim();
  if (!cleanKey) {
    throw new Error('idempotencyKey is required to sign a durable live action request.');
  }
  const tsMs = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  const unsignedRequest = {
    schemaVersion: LIVE_ACTION_SCHEMA_VERSION,
    action: cleanAction,
    instanceId,
    roomId: cleanRoomId,
    workOrderId: cleanWorkOrderId,
    idempotencyKey: cleanKey,
    emittedAt: new Date(tsMs).toISOString(),
    emittedAtMs: tsMs,
    payload: payload && typeof payload === 'object' ? payload : {},
  };
  return {
    ...unsignedRequest,
    signature: computeLiveActionSignature(unsignedRequest, secret),
  };
}

export function createHubActionClient({
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowProvider = () => Date.now(),
  timeoutMs = DEFAULT_LIVE_ACTION_TIMEOUT_MS,
  hubUrl = '',
  bridgeSecret = '',
} = {}) {
  return async function invokeHubAction({ action, roomId, workOrderId, idempotencyKey, payload = {} }) {
    const origin = normalizeHubOrigin(hubUrl || env?.HUB_PUBLIC_URL || env?.HUB_DURABLE_CALLBACK_BASE_URL || '');
    if (!origin) {
      throw new Error('HUB_PUBLIC_URL is required to execute live durable workflow activities.');
    }
    const secret = String(bridgeSecret || env?.HUB_DURABLE_BRIDGE_SECRET || '').trim();
    if (!secret) {
      throw new Error('HUB_DURABLE_BRIDGE_SECRET is required to execute live durable workflow activities.');
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch implementation is required for live durable workflow activities.');
    }

    const signedBody = createSignedLiveActionRequest({
      action,
      roomId,
      workOrderId,
      idempotencyKey,
      payload,
      secret,
      nowMs: nowProvider(),
    });

    const url = `${origin}${LIVE_ACTION_CALLBACK_PATH}`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Hub-Durable-Signature': signedBody.signature,
        'X-Hub-Durable-Timestamp': String(signedBody.emittedAtMs),
      },
      body: JSON.stringify(signedBody),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response?.ok) {
      const code = data?.code || `HTTP_${response?.status || 0}`;
      const detail = data?.error || response?.statusText || 'Hub internal callback failed';
      const err = new Error(`Durable live action ${action} failed (${code}): ${detail}`);
      err.status = response?.status || 0;
      err.code = code;
      err.responseBody = data;
      throw err;
    }

    return data && typeof data === 'object' ? data : { ok: true };
  };
}

export function createLiveActivityHandlers(options = {}) {
  const invoke = createHubActionClient(options);

  async function executeLifecycleActionActivity(input, context) {
    const action = String(input?.action || LIVE_ACTION_BY_INTENT[input?.intent] || '').trim();
    if (!action) {
      throw new Error(`Unsupported live lifecycle intent: ${input?.intent || '(empty)'}`);
    }
    const result = await invoke({
      action,
      roomId: input?.roomId,
      workOrderId: input?.workOrderId,
      idempotencyKey: input?.idempotencyKey,
      payload: {
        intent: input?.intent || action,
        fromState: input?.fromState || null,
        toState: input?.toState || null,
        repo: input?.repo || '',
        timestampIso: input?.timestampIso || null,
        detail: input?.detail && typeof input.detail === 'object' ? input.detail : {},
      },
    });
    if (typeof context?.log === 'function') {
      context.log(JSON.stringify({
        kind: 'durableLiveAction',
        action,
        instanceId: input?.instanceId || '',
        idempotencyKey: input?.idempotencyKey || '',
        deduplicated: Boolean(result?.deduplicated),
        sideEffectExecuted: result?.sideEffectExecuted !== false,
      }));
    }
    return {
      ...result,
      shadowMode: false,
      sideEffectExecuted: result?.sideEffectExecuted !== false,
      action,
    };
  }

  async function probeLiveEvidenceActivity(input) {
    const result = await invoke({
      action: 'ProbeEvidence',
      roomId: input?.roomId,
      workOrderId: input?.workOrderId,
      idempotencyKey: input?.idempotencyKey,
      payload: {
        attempt: Number(input?.attempt || 1),
        repo: input?.repo || '',
      },
    });
    return {
      shadowMode: false,
      sideEffectExecuted: false,
      readOnly: true,
      idempotencyKey: input?.idempotencyKey || '',
      outcome: result?.outcome || 'inconclusive',
      receipt: result?.receipt || null,
    };
  }

  async function checkLiveCiStatusActivity(input) {
    const result = await invoke({
      action: 'CheckCiStatus',
      roomId: input?.roomId,
      workOrderId: input?.workOrderId,
      idempotencyKey: input?.idempotencyKey,
      payload: {
        repo: input?.repo || '',
        prNumber: input?.prNumber || null,
        headSha: input?.headSha || null,
        stage: input?.stage || null,
        attempt: Number(input?.attempt || 1),
      },
    });
    return {
      shadowMode: false,
      sideEffectExecuted: false,
      readOnly: true,
      idempotencyKey: input?.idempotencyKey || '',
      status: result?.status || 'in_flight',
      headSha: result?.headSha || input?.headSha || null,
    };
  }

  async function readLiveGitHubMergeActivity(input) {
    const result = await invoke({
      action: 'ReadGitHubMerge',
      roomId: input?.roomId,
      workOrderId: input?.workOrderId,
      idempotencyKey: input?.idempotencyKey,
      payload: {
        repo: input?.repo || '',
        prNumber: input?.prNumber || null,
        headSha: input?.headSha || null,
        attempt: Number(input?.attempt || 1),
      },
    });
    return {
      shadowMode: false,
      sideEffectExecuted: false,
      readOnly: true,
      idempotencyKey: input?.idempotencyKey || '',
      merged: Boolean(result?.merged),
      mergeCommitSha: result?.mergeCommitSha || null,
      attempt: Number(input?.attempt || 1),
    };
  }

  async function verifyLiveDeployProofActivity(input) {
    const result = await invoke({
      action: 'VerifyDeployProof',
      roomId: input?.roomId,
      workOrderId: input?.workOrderId,
      idempotencyKey: input?.idempotencyKey,
      payload: {
        repo: input?.repo || '',
        mergeCommitSha: input?.mergeCommitSha || null,
      },
    });
    return {
      shadowMode: false,
      sideEffectExecuted: false,
      readOnly: true,
      idempotencyKey: input?.idempotencyKey || '',
      status: result?.status || 'not_applicable',
      deployCommitSha: result?.deployCommitSha || null,
    };
  }

  return {
    executeLifecycleActionActivity,
    probeLiveEvidenceActivity,
    checkLiveCiStatusActivity,
    readLiveGitHubMergeActivity,
    verifyLiveDeployProofActivity,
  };
}

const defaultHandlers = createLiveActivityHandlers();

export const {
  executeLifecycleActionActivity,
  probeLiveEvidenceActivity,
  checkLiveCiStatusActivity,
  readLiveGitHubMergeActivity,
  verifyLiveDeployProofActivity,
} = defaultHandlers;

export function registerWorkOrderLiveActivities(df, options = {}) {
  const handlers = Object.keys(options).length > 0 ? createLiveActivityHandlers(options) : defaultHandlers;
  df.app.activity(LIVE_ACTIVITY_NAMES.EXECUTE_LIFECYCLE_ACTION, { handler: handlers.executeLifecycleActionActivity });
  df.app.activity(LIVE_ACTIVITY_NAMES.PROBE_LIVE_EVIDENCE, { handler: handlers.probeLiveEvidenceActivity });
  df.app.activity(LIVE_ACTIVITY_NAMES.CHECK_LIVE_CI_STATUS, { handler: handlers.checkLiveCiStatusActivity });
  df.app.activity(LIVE_ACTIVITY_NAMES.READ_LIVE_GITHUB_MERGE, { handler: handlers.readLiveGitHubMergeActivity });
  df.app.activity(LIVE_ACTIVITY_NAMES.VERIFY_LIVE_DEPLOY_PROOF, { handler: handlers.verifyLiveDeployProofActivity });
}
