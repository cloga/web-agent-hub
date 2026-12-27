// Adapter-agnostic helpers for detecting unsupported reasoningEffort errors
// and performing zero-side-effect downgrade / retry across host adapters.

const REASONING_KEY_RE = /\breasoning(?:\s+effort|Effort|_effort)?\b|\beffort\b/i;
const UNSUPPORTED_RE = /\bnot\s+supported\b|\bunsupported(?:\s+(?:param|parameter|value|option|field|effort|reasoning))?\b|\binvalid\s+(?:param|parameter|value|option|field|effort|reasoning)\b|\bunknown\s+(?:param|parameter|option|field)\b|\bunrecognized\s+(?:param|parameter|option|field)\b|\bdoes\s+not\s+support\b/i;

const DOWNGRADE_LADDER = Object.freeze({
  max: 'xhigh',
  xhigh: 'high',
  high: '',
  medium: '',
  low: '',
});

export function isUnsupportedReasoningEffortError(err, isAuthError = null) {
  const msg = String((err && err.message) || err || '');
  if (!msg) return false;
  if (typeof isAuthError === 'function' && isAuthError(msg)) return false;
  return REASONING_KEY_RE.test(msg) && UNSUPPORTED_RE.test(msg);
}

// Backward-compatible alias used by copilot-worker.
export const isSendReasoningEffortUnsupportedError = isUnsupportedReasoningEffortError;

export function nextFallbackReasoningEffort(currentEffort) {
  const key = String(currentEffort || '').trim().toLowerCase();
  return Object.hasOwn(DOWNGRADE_LADDER, key) ? DOWNGRADE_LADDER[key] : '';
}

export function stripReasoningEffort(selection) {
  if (!selection || typeof selection !== 'object') return selection;
  const { reasoningEffort: _omitted, ...cleared } = selection;
  return cleared;
}
