'use strict';

const COPILOT_SIGNED_OUT = 'auth.hub/copilot-signed-out';

function normalizeCopilotAuthStatus(value) {
  if (value === 'auth_required') return 'signed_out';
  return ['authenticated', 'signed_out', 'unknown'].includes(value) ? value : undefined;
}

function copilotAuthStatus(host) {
  return host?.adapterType === 'copilot-cli'
    ? normalizeCopilotAuthStatus(host.copilotAuthStatus ?? host.controlPlane?.copilotAuthStatus) || 'unknown'
    : undefined;
}

function nextCopilotAuth(host, reported, observedAtMs) {
  const status = normalizeCopilotAuthStatus(reported);
  if (!status || status === 'unknown' || !Number.isFinite(observedAtMs)) return null;
  const previousAt = Date.parse(host.copilotAuthObservedAt);
  if (observedAtMs < previousAt || (observedAtMs === previousAt && host.copilotAuthStatus === 'signed_out')) return null;
  const at = new Date(observedAtMs).toISOString();
  return {
    copilotAuthStatus: status,
    copilotAuthObservedAt: at,
    copilotAuthFailedAt: status === 'signed_out' ? at : undefined,
  };
}

function isCopilotSignOut(text) {
  const diagnostic = typeof text === 'string'
    ? text.split(/\r?\n\r?\n---\r?\n(?=⚠)/u).at(-1).trim().replace(/^⚠️?\s*/u, '') : '';
  return /^(?:(?:Error:\s*)?This session is not signed in\b|Copilot CLI 尚未登录认证|(?:Error:\s*)?(?:GitHub )?Copilot(?: CLI)?(?:\s*:\s*|\s+)not signed in\b)/iu.test(diagnostic)
    || /^(?:Error:\s*)?(?:you(?: are|'re) )?not signed in[.!]?$/iu.test(diagnostic);
}

function readTurnAuthRequired(body) {
  const kind = body.authRequired?.kind;
  return body.role === 'system' && body.status === 'failed' && (kind === 'copilot' || kind === 'github') ? { kind } : null;
}

async function observeCopilotTurn(store, hostId, message) {
  if (!message?.turnId) return;
  const failed = message.status === 'failed' && (message.role === 'system' || message.role === 'assistant')
    && (message.authRequired?.kind === 'copilot' || (message.authRequired?.kind !== 'github'
      && (isCopilotSignOut(message.executionError) || isCopilotSignOut(message.content))));
  const completed = message.role === 'assistant' && (message.status === 'completed'
    || (!message.status && !message.workOrderWait && Number.isFinite(message.durationMs)));
  if (!failed && !completed) return;
  try {
    await store.upsertHost({ hostId, copilotAuthStatus: failed ? 'signed_out' : 'authenticated' }, {
      authOnly: true, authObservedAtMs: Date.parse(message.createdAt),
    });
  } catch {
    // The receipt is already committed. Its settlement must not depend on the host projection.
    console.warn('[host] COPILOT_AUTH_OBSERVATION_FAILED', { hostId, outcome: failed ? 'signed_out' : 'authenticated' });
  }
}

module.exports = { COPILOT_SIGNED_OUT, normalizeCopilotAuthStatus, copilotAuthStatus, nextCopilotAuth,
  isCopilotSignOut, readTurnAuthRequired, observeCopilotTurn };
