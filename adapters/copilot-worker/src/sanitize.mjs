// Migrated from Example-portal `copilot_relay_events.py`:
// Secret redaction & human-readable tool detail extraction before publishing to cloud.
import { stripVTControlCharacters } from 'node:util';
export { stripSystemInjections } from '../../shared/hostTaskContext.mjs';

const SECRET_REDACT_RE =
  /(?:\bBearer\s+[A-Za-z0-9._\-+/=]{12,}|\bgh[pousr]_[A-Za-z0-9_]{16,}|\bak_[A-Za-z0-9_\-]{16,}|\bsk-[A-Za-z0-9_\-]{16,}|\bAccountKey=[^;\s]+|\bsig=[^&\s]+|\b(?:API_?KEY|SECRET|TOKEN|PASSWORD)\s*=+\s*[^\s,;"']{8,})/gi;

export function sanitizeRelayText(text, maxLen = 4000) {
  const cleaned = stripVTControlCharacters(String(text || '')).replace(SECRET_REDACT_RE, '[REDACTED]');
  return cleaned.slice(0, maxLen);
}

export function extractToolDetail(toolName, rawArgs, fallback = '') {
  let args = {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    args = rawArgs;
  } else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed;
      }
    } catch {
      args = {};
    }
  }

  let detail = '';
  const name = String(toolName || '').trim();
  if (name === 'powershell' || name === 'bash' || name === 'shell') {
    detail = String(args.description || args.command || '');
  } else if (name === 'view' || name === 'edit' || name === 'create') {
    detail = String(args.path || '');
  } else if (name === 'grep' || name === 'rg' || name === 'glob') {
    detail = String(args.pattern || args.path || '');
  } else if (name === 'task_complete') {
    detail = String(args.summary || '');
  } else {
    for (const key of ['description', 'summary', 'path', 'query', 'command', 'name', 'url']) {
      if (args[key]) {
        detail = String(args[key]);
        break;
      }
    }
  }

  const collapsed = (detail || fallback || '').replace(/\s+/g, ' ').trim();
  return sanitizeRelayText(collapsed, 180);
}
