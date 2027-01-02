// Shared PreToolUse / PostToolUse guards.
// - PostToolUse: secret redaction + head/tail truncation for oversized tool output.
// - PreToolUse: conservative anti-pager rewrite for shell `git` read commands.
// Shared host adapters import this module; see each runner for runtime-specific hook seams.
import { configureToolMeter, observeToolOutput } from './contextFootprint.mjs';

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 64_000;
export const VOICE_TOOL_OUTPUT_MAX_CHARS = 12_000;
const MIN_POSITIVE_OUTPUT_MAX_CHARS = 4_000;
const HEAD_RATIO = 0.6;
const NEWLINE_SNAP_WINDOW = 200;

const SHELL_TOOL_NAMES = new Set([
  'powershell', 'pwsh', 'bash', 'shell', 'sh', 'zsh', 'cmd',
  'terminal', 'run_in_terminal', 'run_command',
]);

// Matches leading `git [ -C <dir> ] <pager-subcommand>` without `--no-pager` / `-P` / `GIT_PAGER=`.
const GIT_PAGER_CMD_RE = /^(\s*)(git)(\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?)(log|diff|show|branch|tag|shortlog|blame)\b/;
const GIT_HAS_NO_PAGER_RE = /(?:^|\s)(?:--no-pager|-P)(?:\s|$)|GIT_PAGER=/;

const SECRET_RULES = [
  {
    category: 'PRIVATE_KEY',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED:PRIVATE_KEY]',
  },
  {
    category: 'GITHUB_TOKEN',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b/g,
    replace: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    category: 'GITHUB_TOKEN',
    re: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
    replace: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    category: 'API_KEY',
    re: /\bsk-(?:proj-|ant-api\d*-)?[A-Za-z0-9_-]{20,200}\b/g,
    replace: '[REDACTED:API_KEY]',
  },
  {
    category: 'AWS_ACCESS_KEY',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    category: 'AZURE_KEY',
    re: /\b(AccountKey|SharedAccessKey|AccessKey)=([^;\s"']{16,})/g,
    replace: '$1=[REDACTED:AZURE_KEY]',
  },
  {
    category: 'AZURE_SAS',
    re: /([?&]sig=)([A-Za-z0-9%+/=]{24,})/g,
    replace: '$1[REDACTED:AZURE_SAS]',
  },
  {
    category: 'BEARER_TOKEN',
    re: /(\bBearer\s+)(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9._~+/-]{32,}=*)/g,
    replace: '$1[REDACTED:BEARER_TOKEN]',
  },
  {
    category: 'ENV_SECRET',
    re: /(\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|GH_TOKEN|AZURE_CLIENT_SECRET|AZURE_STORAGE_KEY|WEB_PUBSUB_CONNECTION_STRING|DATABASE_URL|API_SECRET|CLIENT_SECRET|API_KEY|ACCESS_TOKEN|PASSWORD)["']?\s*[:=]\s*["']?)([^\s"'`;]{12,})(["']?)/gi,
    replace: '$1[REDACTED:ENV_SECRET]$3',
  },
];

function parseBoolEnv(raw, defaultValue) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  return defaultValue;
}

function parseMaxCharsEnv(raw, defaultValue) {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (!Number.isFinite(n) || n < 0) return defaultValue;
  if (n === 0) return 0;
  return Math.max(MIN_POSITIVE_OUTPUT_MAX_CHARS, Math.floor(n));
}

// Both gateway prefixes use this marker. It selects limits only, never permissions.
export function isStackChanVoicePrompt(prompt) {
  return typeof prompt === 'string' && prompt.trimStart().startsWith('[StackChan 语音对话]');
}

export function resolveToolGuardConfig(env = process.env, { isVoiceTurn = false, toolContext } = {}) {
  const spill = toolContext?.spill && parseBoolEnv(env?.WEB_AGENT_HUB_TOOL_OUTPUT_SPILL, true) ? toolContext.spill : null;
  const maxChars = parseMaxCharsEnv(env?.WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS, spill ? 16_000 : DEFAULT_TOOL_OUTPUT_MAX_CHARS);
  const voiceMax = parseMaxCharsEnv(env?.WEB_AGENT_HUB_VOICE_TOOL_OUTPUT_MAX_CHARS, spill ? 6000 : VOICE_TOOL_OUTPUT_MAX_CHARS);
  const maxOutputChars = isVoiceTurn && voiceMax ? Math.min(voiceMax, maxChars || Infinity) : maxChars;
  configureToolMeter(toolContext?.metrics, {
    isVoiceTurn, spill, maxOutputChars, optIn: env?.WEB_AGENT_HUB_VOICE_SLIM_TOOL_OUTPUT === '1',
  });
  return {
    ...(spill ? { spill } : {}),
    ...(toolContext?.metrics ? { metrics: toolContext.metrics } : {}),
    redactOutput: Boolean(toolContext || isVoiceTurn) || parseBoolEnv(env?.WEB_AGENT_HUB_TOOL_OUTPUT_REDACT, false),
    maxOutputChars,
    ...(isVoiceTurn ? { isVoiceTurn: true } : {}),
    inputGuard: parseBoolEnv(env?.WEB_AGENT_HUB_TOOL_INPUT_GUARD, true),
  };
}

export function redactToolOutputSecrets(text) {
  if (typeof text !== 'string' || !text) {
    return { text: typeof text === 'string' ? text : '', redacted: false, count: 0, categories: [] };
  }
  let out = text;
  let count = 0;
  const categories = new Set();
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    let matched = false;
    out = out.replace(rule.re, (...args) => {
      matched = true;
      count += 1;
      if (typeof rule.replace === 'string' && rule.replace.includes('$')) {
        // Support $1, $2, $3 capture groups cleanly.
        return rule.replace.replace(/\$(\d)/g, (_, idx) => args[Number(idx)] ?? '');
      }
      return rule.replace;
    });
    if (matched) categories.add(rule.category);
  }
  return { text: out, redacted: count > 0, count, categories: [...categories] };
}

export function truncateToolOutput(text, maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS, spill) {
  if (typeof text !== 'string' || !maxChars || maxChars <= 0 || text.length <= maxChars) {
    return {
      text: typeof text === 'string' ? text : '',
      truncated: false,
      originalChars: typeof text === 'string' ? text.length : 0,
      omittedChars: 0,
    };
  }
  const originalChars = text.length;
  const budget = Math.max(MIN_POSITIVE_OUTPUT_MAX_CHARS, Math.floor(maxChars));
  if (originalChars <= budget) {
    return { text, truncated: false, originalChars, omittedChars: 0 };
  }

  // Reserve room for the truncation marker so total length stays near `budget`.
  const markerReserve = spill ? 320 : 220;
  const usable = Math.max(1000, budget - markerReserve);
  let headLen = Math.floor(usable * HEAD_RATIO);
  let tailLen = usable - headLen;

  // Snap head end backward to a newline when one is close, avoiding mid-line splits.
  const headNewline = text.lastIndexOf('\n', headLen);
  if (headNewline > headLen - NEWLINE_SNAP_WINDOW && headNewline > 0) {
    headLen = headNewline;
  }
  let tailStart = originalChars - tailLen;
  const tailNewline = text.indexOf('\n', tailStart);
  if (tailNewline !== -1 && tailNewline < tailStart + NEWLINE_SNAP_WINDOW && tailNewline < originalChars - 1) {
    tailStart = tailNewline + 1;
  }

  const omittedSlice = text.slice(headLen, tailStart);
  const omittedChars = omittedSlice.length;
  if (omittedChars <= 0) {
    return { text, truncated: false, originalChars, omittedChars: 0 };
  }
  let omittedLines = 1;
  for (let i = 0; i < omittedSlice.length; i += 1) {
    if (omittedSlice.charCodeAt(i) === 10) omittedLines += 1;
  }
  const hint = spill?.spillId
    ? `${spill.lines} lines, ${spill.bytes} bytes; read_tool_output_slice({"spillId":"${spill.spillId}","offsetChars":${headLen},"limitChars":2000}) or use query`
    : `${spill?.error ? `NOT recoverable: ${spill.error}; ` : ''}head & tail preserved — narrow your command/view_range if you need the middle`;
  const marker = `\n\n...[web-agent-hub truncated ${omittedChars} chars (~${omittedLines} lines) of ${originalChars} total; ${hint}]...\n\n`;
  return {
    text: text.slice(0, headLen) + marker + text.slice(tailStart),
    truncated: true,
    originalChars,
    omittedChars,
  };
}

export function guardToolOutput(text, config = resolveToolGuardConfig()) {
  if (typeof text !== 'string' || !text) {
    return { text: typeof text === 'string' ? text : '', changed: false, redactedCount: 0, categories: [], truncated: false, omittedChars: 0 };
  }
  let current = text;
  let redactedCount = 0;
  let categories = [];
  if (config?.spill || config?.redactOutput !== false) {
    const r = redactToolOutputSecrets(current);
    current = r.text;
    redactedCount = r.count;
    categories = r.categories;
  }
  let truncated = false;
  let omittedChars = 0;
  const maxChars = config?.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS;
  const rawChars = current.length;
  let spill;
  if (maxChars > 0 && current.length > Math.max(maxChars, MIN_POSITIVE_OUTPUT_MAX_CHARS)) {
    spill = config?.spill?.saveRedacted(current);
    const t = truncateToolOutput(current, maxChars, spill);
    if (config?.metrics) {
      if (spill?.spillId) config.metrics.toolSpills++;
      config.metrics.toolCharsSaved += current.length - t.text.length;
    }
    current = t.text;
    truncated = t.truncated;
    omittedChars = t.omittedChars;
  }
  observeToolOutput(config?.metrics, rawChars, current);
  return {
    text: current,
    changed: redactedCount > 0 || truncated,
    redactedCount,
    categories,
    truncated,
    omittedChars,
    ...(spill?.spillId ? { spill } : {}),
  };
}

export function guardCopilotToolResult(toolResult, config = resolveToolGuardConfig()) {
  if (!toolResult || typeof toolResult !== 'object' || typeof toolResult.textResultForLlm !== 'string') {
    return null;
  }
  const guarded = guardToolOutput(toolResult.textResultForLlm, config);
  if (!guarded.changed) return null;
  return {
    modifiedResult: {
      ...toolResult,
      textResultForLlm: guarded.text,
    },
    changed: true,
    redactedCount: guarded.redactedCount,
    categories: guarded.categories,
    truncated: guarded.truncated,
    omittedChars: guarded.omittedChars,
  };
}

function sanitizeDshContentField(value, config) {
  if (typeof value === 'string') {
    const g = guardToolOutput(value, config);
    return g.changed ? { value: g.text, changed: true, redactedCount: g.redactedCount, truncated: g.truncated } : null;
  }
  if (Array.isArray(value)) {
    if ((config.isVoiceTurn || config.spill) && config.maxOutputChars) {
      const blocks = value.filter((item) => item?.type === 'text' && typeof item.text === 'string');
      if (blocks.length > 1 && blocks.reduce((n, item) => n + item.text.length, 0) > config.maxOutputChars) {
        const g = guardToolOutput(blocks.map((item) => item.text).join('\n'), config);
        const next = value.flatMap((item) => item?.type !== 'text' || typeof item.text !== 'string' ? [item]
          : item === blocks[0] ? [{ ...item, text: g.text }] : []);
        return { value: next, changed: true, redactedCount: g.redactedCount, truncated: g.truncated };
      }
    }
    let anyChanged = false;
    let redactedCount = 0;
    let truncated = false;
    const next = value.map((item) => {
      if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
        const g = guardToolOutput(item.text, config);
        if (g.changed) {
          anyChanged = true;
          redactedCount += g.redactedCount;
          truncated = truncated || g.truncated;
          return { ...item, text: g.text };
        }
      }
      return item;
    });
    return anyChanged ? { value: next, changed: true, redactedCount, truncated } : null;
  }
  return null;
}

// Safely sanitizes writable DSH tool result payloads in-place during `tools/post-execute`.
export function guardDshToolResult(result, config = resolveToolGuardConfig()) {
  if (!result || typeof result !== 'object') return null;
  let changed = false;
  let redactedCount = 0;
  let truncated = false;

  const tryAssign = (target, key, nextVal) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc && desc.writable === false && !desc.set) return false;
      target[key] = nextVal;
      return true;
    } catch {
      return false;
    }
  };

  const fields = [[result, 'content'], [result.message, 'content']];
  if (result.isError) fields.push([result, 'message'], [result, 'error'], [result.error, 'message'], [result.error?.info, 'message']);
  const sanitized = new Map();
  for (const [target, key] of fields) {
    const raw = target?.[key];
    if (typeof raw !== 'string' && !Array.isArray(raw)) continue;
    if (!sanitized.has(raw)) sanitized.set(raw, sanitizeDshContentField(raw, config));
    const guarded = sanitized.get(raw);
    if (guarded && tryAssign(target, key, guarded.value)) {
      changed = true;
      redactedCount += guarded.redactedCount;
      truncated ||= guarded.truncated;
    }
  }
  return changed ? { changed: true, redactedCount, truncated } : null;
}

// Conservative PreToolUse input guard: only injects `--no-pager` into leading shell `git`
// read commands to prevent interactive pager hangs. Zero impact on other tools or commands.
export function guardToolInputArgs(toolName, toolArgs, config = resolveToolGuardConfig()) {
  if (config?.inputGuard === false) return null;
  const lower = String(toolName || '').trim().toLowerCase();
  if (!SHELL_TOOL_NAMES.has(lower)) return null;
  if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) return null;

  const field = typeof toolArgs.command === 'string' ? 'command'
    : (typeof toolArgs.cmd === 'string' ? 'cmd' : '');
  if (!field) return null;

  const raw = toolArgs[field];
  // Only rewrite single-line commands so multiline scripts / heredocs are never altered.
  if (!raw || raw.includes('\n') || raw.includes('\r')) return null;
  if (GIT_HAS_NO_PAGER_RE.test(raw)) return null;
  if (!GIT_PAGER_CMD_RE.test(raw)) return null;

  const rewritten = raw.replace(GIT_PAGER_CMD_RE, '$1$2 --no-pager$3$4');
  if (rewritten === raw) return null;
  return {
    modifiedArgs: { ...toolArgs, [field]: rewritten },
    changed: true,
    reasons: ['git_no_pager'],
  };
}
