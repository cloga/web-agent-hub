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
  none: 'low',
});

// The independently deployed API mirrors this policy in superMasterReasoning.js.
const MODEL_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const effortKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

function supportedLevels(supportedEfforts) {
  if (!Array.isArray(supportedEfforts)) return [];
  const levels = supportedEfforts.map(effortKey);
  return MODEL_EFFORTS.filter(level => levels.includes(level));
}

export function modelMinReasoningEffort(modelId, { supportedEfforts } = {}) {
  const [minimum] = supportedLevels(supportedEfforts);
  if (minimum) return minimum;
  const name = effortKey(modelId).split('/').pop();
  return /^(?:gemini-(?:4-(?:neon|carbon)|3|2\.5-pro)|claude-(?:opus|sonnet)-4|gpt-[56]|o[134])\b/.test(name)
    ? 'low' : 'none';
}

export function normalizeReasoningEffortForModel(modelId, requestedEffort, options = {}) {
  const requested = effortKey(requestedEffort);
  const levels = supportedLevels(options.supportedEfforts);
  const minEffort = levels[0] || modelMinReasoningEffort(modelId);
  const rank = MODEL_EFFORTS.indexOf(requested);
  if (rank < 0) return { effort: '', mapped: false, minEffort };
  let effort = requested;
  if (requested === 'none') effort = minEffort;
  else if (levels.length && !levels.includes(requested)) {
    effort = levels.findLast(level => MODEL_EFFORTS.indexOf(level) <= rank) || minEffort;
  }
  return { effort, mapped: effort !== requested, minEffort };
}

export function reportedReasoningEffort(tel = {}, meta = {}) {
  const primary = row => row.responseEvidence?.source === 'primary-assistant-response' ? row.responseEvidence.effort : '';
  const applied = [primary(tel), primary(meta), tel.effectiveEffort, meta.effectiveEffort,
    tel.configuredEffort, meta.configuredEffort, tel.reasoningEffort];
  return applied.map(effortKey).find(value => value === 'auto' || MODEL_EFFORTS.includes(value))
    || (tel.effortFallback === true || meta.effortFallback === true ? 'auto' : '');
}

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
