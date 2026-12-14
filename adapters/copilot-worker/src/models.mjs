// Migrated from Example-portal `copilot_relay_models.py`:
// Strict model ID validation (prevents CLI flag injection via `--model <value>`)
// and curated catalog verified against `copilot.exe 1.0.119-3`.

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const DEFAULT_COPILOT_MODELS = Object.freeze([
  'auto',
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-luna',
  'gpt-5.3-codex',
  'mai-code-2',
  'mai-code-2-flash',
  'mai-code-1.1-flash',
  'gemini-4-carbon',
  'gemini-4-neon',
  'grok-4.7',
  'grok-4.6',
]);

export function normalizeModelId(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const cleaned = text.includes('/') ? text.split('/').pop().trim() : text;
  if (!MODEL_ID_RE.test(cleaned)) {
    throw new Error(`Invalid Copilot model identifier: ${text.slice(0, 64)}`);
  }
  return cleaned;
}

export function serializeModelList(models, { limit = 40 } = {}) {
  if (!Array.isArray(models) || models.length === 0) {
    return [...DEFAULT_COPILOT_MODELS];
  }

  const out = [];
  const seen = new Set();
  for (const item of models) {
    if (item && typeof item === 'object') {
      const policyState = item.policy && item.policy.state;
      if (String(policyState || '').toLowerCase() === 'disabled') continue;
    }
    const rawId = typeof item === 'string' ? item : (item && item.id);
    const id = String(rawId || '').trim();
    if (!id || seen.has(id) || !MODEL_ID_RE.test(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out.length > 0 ? out : [...DEFAULT_COPILOT_MODELS];
}

export function exactRecoveryModelId(id) {
  return typeof id === 'string' && MODEL_ID_RE.test(id) && !['auto', 'fusion'].includes(id.toLowerCase());
}

export function recoveryModelCatalog(rows) {
  const valid = rows.filter((entry) => exactRecoveryModelId(entry?.id));
  const counts = new Map();
  for (const { id } of valid) counts.set(id, (counts.get(id) || 0) + 1);
  const disabled = new Set(valid.filter(({ policy }) => policy?.state === 'disabled').map(({ id }) => id));
  return {
    source: 'live',
    models: [...counts.keys()].filter((id) => !disabled.has(id) && counts.get(id) === 1).slice(0, 40),
    disabled: [...disabled].slice(0, 40),
  };
}

export function isModelRejection(message) {
  return /^(?:Execution failed:\s*)?Model\s+["'][^"' ]+["']\s+is not available\b/i.test(String(message || ''));
}
