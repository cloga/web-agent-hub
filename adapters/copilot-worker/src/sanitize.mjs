// Migrated from Example-portal `copilot_relay_events.py`:
// Secret redaction & human-readable tool detail extraction before publishing to cloud.
import { stripVTControlCharacters } from 'node:util';

const SECRET_REDACT_RE =
  /(?:Bearer\s+[A-Za-z0-9._\-+/=]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|ak_[A-Za-z0-9_\-]{16,}|sk-[A-Za-z0-9_\-]{16,}|AccountKey=[^;\s]+|sig=[^&\s]+|(?:API_?KEY|SECRET|TOKEN|PASSWORD)\s*=+\s*[^\s,;"']{8,})/gi;

const SYSTEM_INJECTION_BLOCK_RE =
  /<(system[-_]reminder|system[-_]notification|current_datetime|app_user_message_source_json)>[\s\S]*?<\/\1>/gi;
const SUPER_MASTER_PROMPT_WRAPPER_RE =
  /^\s*\[Super Master 总助手行为约束\][\s\S]*?\[人类当前提问\]\s*/;

export function stripSystemInjections(text) {
  let cleaned = stripVTControlCharacters(String(text || '')).replace(SYSTEM_INJECTION_BLOCK_RE, '');
  if (/^\s*<system[-_](?:reminder|notification)>/i.test(cleaned)
    || /<system-reminder>\s*\[Page context: untrusted read-only data\]/i.test(cleaned)) {
    return '';
  }
  cleaned = cleaned.replace(SUPER_MASTER_PROMPT_WRAPPER_RE, '');
  return cleaned.trim();
}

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
