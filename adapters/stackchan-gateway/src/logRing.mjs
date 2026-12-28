const DEFAULT_MAX_LOGS = 120;
const MAX_LINE_CHARS = 360;

const REDACT_PATTERNS = Object.freeze([
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]'],
  [/([?&](?:token|sig|api[_-]?key|access[_-]?key|secret|password|auth)=)[^&\s]+/gi, '$1[REDACTED]'],
  [/("(?:token|apiKey|api_key|accessKey|access_key|secret|password|authorization|x-api-key|x-hub-host-token)"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2'],
  [/\b((?:x-api-key|x-hub-host-token|ocp-apim-subscription-key|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]'],
]);

export function redactLogText(raw, maxLen = MAX_LINE_CHARS) {
  let text = String(raw ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim();
  for (const [re, replacement] of REDACT_PATTERNS) {
    text = text.replace(re, replacement);
  }
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function formatArgs(args) {
  return args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.message || String(a);
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}

/**
 * Bounded in-memory sanitized log ring buffer wrapping a base console/logger.
 * Enables zero-LLM remote read-only diagnostics without disk I/O or secret leaks.
 */
export function createLogRingBuffer({ maxEntries = DEFAULT_MAX_LOGS, baseLogger = console, nowImpl = Date.now } = {}) {
  const cap = Math.max(10, Math.min(500, Math.floor(Number(maxEntries) || DEFAULT_MAX_LOGS)));
  const entries = [];

  function push(level, args) {
    const message = redactLogText(formatArgs(args));
    if (!message) return;
    entries.push({ ts: new Date(nowImpl()).toISOString(), level, message });
    if (entries.length > cap) entries.splice(0, entries.length - cap);
  }

  const logger = {
    info: (...args) => { push('info', args); baseLogger?.info?.(...args); },
    log: (...args) => { push('info', args); baseLogger?.log?.(...args); },
    warn: (...args) => { push('warn', args); baseLogger?.warn?.(...args); },
    error: (...args) => { push('error', args); baseLogger?.error?.(...args); },
  };

  function getRecent(limit = 40) {
    const n = Math.max(1, Math.min(cap, Math.floor(Number(limit) || 40)));
    return entries.slice(-n);
  }

  function clear() {
    entries.length = 0;
  }

  return { logger, getRecent, clear };
}
