import { createHash } from 'node:crypto';
import { safeToolIdentifier } from './tool-telemetry.mjs';
import { isBuiltinReadTool, isReadonlyDiagnosticTool } from './policy.mjs';
import { isIndependentRead } from './readonlyToolExecutor.mjs';

export function repeatedReadOrFailure(window) {
  const { toolName, argsHash, outcomeKind } = window.at(-1);
  if (!argsHash || !(outcomeKind === 'error' || isIndependentRead(toolName)
    || isBuiltinReadTool(toolName) || isReadonlyDiagnosticTool(toolName))) return false;
  return window.slice(-8, -1).some((p) => p.toolName === toolName && p.argsHash === argsHash);
}

const MAX_FINGERPRINT_CHARS = 32_768;
const MAX_OUTCOME_TEXT_CHARS = 16_384;
const VOLATILE_KEY = /^(?:(?:tool_?)?call_?id|request_?id|timestamp|traceparent|tracestate|trace_?id|span_?id)$/i;
const FILE_MUTATING_TOOL_RE = /^(?:edit|create|apply_patch|patch|write|write_file|create_file|delete_file|remove_file|save_file|fs_write|fs_edit|write_to_file|patch_file|str_replace|str_replace_editor|replace_string_in_file|multi_replace_string_in_file|insert_edit_into_file|edit_file|update_file)$/;
export const VERIFICATION_TOOL_RE = /^(?:powershell|pwsh|bash|shell|sh|zsh|cmd|terminal|run_in_terminal|run_command|run_code|shell_exec|run_shell|run_bash|command_exec|exec|execute|run_tests|test|build|lint)$/;
const MILESTONE_TOOL_RE = /^(?:create_pull_request|create_issue|merge_pull_request|git_commit|git_push)$/;
const ORCHESTRATION_TOOL_RE = /^(?:ask_agents|ask_host_readonly|get_global_directory|get_project_directory|get_host_telemetry|get_task_status|list_repo_pull_requests|get_github_auth_status|read_session_reference|read_a2a_payload|manage_watch_batch|manage_task_followup|dispatch_task|handoff_to_chief|run_host_action|list_devices|device_get_diagnostics)$/;
export const SUBAGENT_ROLES = Object.freeze(['critic', 'explore', 'implementation', 'general']);
const CRITIC_SUBAGENT_RE = /(?:^|[^a-z])(?:critic|code[-_ ]?review(?:er)?|security[-_ ]?review(?:er)?|rubber[-_ ]?duck)(?:[^a-z]|$)/i;
const EXPLORE_SUBAGENT_RE = /(?:^|[^a-z])(?:explore|research|investigat(?:e|or|ion)?|audit)(?:[^a-z]|$)/i;
const IMPLEMENTATION_SUBAGENT_RE = /(?:^|[^a-z])(?:general[-_ ]?purpose|impl(?:ement(?:ation)?)?|refactor|cleanup|pr\d+)(?:[^a-z]|$)/i;

export function isCriticSubagentLabel(label) {
  return CRITIC_SUBAGENT_RE.test(String(label || '').trim());
}

function matchSubagentRole(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (CRITIC_SUBAGENT_RE.test(s)) return 'critic';
  if (EXPLORE_SUBAGENT_RE.test(s)) return 'explore';
  if (IMPLEMENTATION_SUBAGENT_RE.test(s)) return 'implementation';
  return '';
}

export function classifySubagentRole(label, agentType = '') {
  return matchSubagentRole(agentType) || matchSubagentRole(label) || 'general';
}

export function sanitizeSubagentLabel(label) {
  return String(label || 'subagent').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48) || 'subagent';
}
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const FAILURE_LINE_RE = /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error|FAIL|FAILED|ERR_[A-Z0-9_]+|error TS\d+|not ok \d+|expected|received|Traceback|Exception|panic:)\b/i;
const GIT_COMMIT_OUT_RE = /\[[\w/.-]+\s+[0-9a-f]{7,40}\]/;
const GITHUB_ITEM_URL_RE = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:pull|issues)\/\d+/i;
const GIT_PUSH_OUT_RE = /\bTo\s+(?:https?:\/\/|git@)\S+[\s\S]{0,200}->\s*\S+/;
const TEST_PASS_RE = /(?:(?:^|\n)\s*(?:ℹ\s*)?(?:pass\s+[1-9]\d*|fail\s+0)\b|\b[1-9]\d*\s+passed\b|\b0\s+failed\b|\ball\s+tests\s+passed\b)/i;

// Drop unrepresentable payloads rather than equating different data with the same truncated prefix.
function fingerprint(value) {
  let remaining = MAX_FINGERPRINT_CHARS;
  let nodes = 128;
  const hash = createHash('sha256');
  const add = (text) => {
    remaining -= text.length;
    if (remaining < 0) return false;
    hash.update(text);
    return true;
  };
  const visit = (item, depth) => {
    if (--nodes < 0 || depth > 8) return false;
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return add(JSON.stringify(item));
    if (typeof item === 'string') return item.length <= remaining && add(JSON.stringify(item));
    if (!item || typeof item !== 'object') return false;
    if (Array.isArray(item)) {
      if (item.length > nodes || !add('[')) return false;
      for (const child of item) if (!visit(child, depth + 1) || !add(',')) return false;
      return add(']');
    }
    if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false;
    const keys = [];
    let inspected = 0;
    for (const key in item) {
      if (++inspected > 128 || key.length > 256) return false;
      if (Object.hasOwn(item, key) && !VOLATILE_KEY.test(key)) keys.push(key);
    }
    if (!add('{')) return false;
    for (const key of keys.sort()) {
      if (!add(JSON.stringify(key)) || !add(':') || !visit(item[key], depth + 1) || !add(',')) return false;
    }
    return add('}');
  };
  return visit(value, 0) ? hash.digest('hex') : undefined;
}

export function fingerprintRunawayArgs(args) {
  if (typeof args === 'string' && args.length <= MAX_FINGERPRINT_CHARS && /^\s*(?:\{|\[)/.test(args)) {
    try {
      args = JSON.parse(args);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  // Distinguish missing input (error-only evidence) from input we could not fingerprint.
  return args === undefined ? undefined : fingerprint(args) ?? null;
}

function extractOutcomeText(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (value.length <= MAX_OUTCOME_TEXT_CHARS) return value;
    return `${value.slice(0, 4096)}\n${value.slice(-(MAX_OUTCOME_TEXT_CHARS - 4097))}`;
  }
  if (Array.isArray(value)) {
    const parts = [];
    let len = 0;
    for (const item of value) {
      const part = extractOutcomeText(item, depth + 1);
      if (!part) continue;
      parts.push(part);
      len += part.length;
      if (len >= MAX_OUTCOME_TEXT_CHARS) break;
    }
    return parts.join('\n').slice(0, MAX_OUTCOME_TEXT_CHARS);
  }
  if (typeof value === 'object') {
    const candidates = [value.text, value.content, value.stdout, value.stderr, value.message, value.output];
    const parts = [];
    for (const item of candidates) {
      const part = extractOutcomeText(item, depth + 1);
      if (part) parts.push(part);
    }
    return parts.join('\n').slice(0, MAX_OUTCOME_TEXT_CHARS);
  }
  return '';
}

export function normalizeToolName(toolName) {
  return safeToolIdentifier(typeof toolName === 'string' ? toolName.trim().toLowerCase() : '');
}

function extractFailureCount(text, success) {
  if (text) {
    const patterns = [
      /(?:^|\n)\s*(?:ℹ\s*)?fail\s+(\d+)\b/gi,
      /\b(\d+)\s+failed\b/gi,
      /\bFound\s+(\d+)\s+errors?\b/gi,
      /\b(\d+)\s+(?:test\s+)?failures?\b/gi,
    ];
    if (success === true) {
      let sawZero = false;
      for (const re of patterns) {
        for (const match of text.matchAll(re)) {
          const count = Number(match[1]);
          if (!Number.isSafeInteger(count)) continue;
          if (count > 0) return undefined;
          if (count === 0) sawZero = true;
        }
      }
      for (const match of text.matchAll(/\b(\d+)\s+errors?\b/gi)) {
        const count = Number(match[1]);
        if (Number.isSafeInteger(count) && count > 0) return undefined;
        if (count === 0) sawZero = true;
      }
      if (sawZero || TEST_PASS_RE.test(text)) return 0;
      return undefined;
    }
    for (const re of patterns) {
      let total = 0;
      for (const match of text.matchAll(re)) {
        const count = Number(match[1]);
        if (Number.isSafeInteger(count) && count > 0) total += count;
      }
      if (total > 0) return total;
    }
    let errTotal = 0;
    for (const match of text.matchAll(/\b(\d+)\s+errors?\b/gi)) {
      const count = Number(match[1]);
      if (Number.isSafeInteger(count) && count > 0) errTotal += count;
    }
    if (errTotal > 0) return errTotal;
    const tapFails = text.match(/^not ok \d+/gm);
    if (tapFails && tapFails.length > 0) return tapFails.length;
    const tsErrors = text.match(/\berror\s+TS\d+:/g);
    if (tsErrors && tsErrors.length > 0) return tsErrors.length;
    return 1;
  }
  return success === false ? 1 : undefined;
}

function fingerprintFailureText(text) {
  if (!text) return undefined;
  const clean = text.replace(ANSI_ESCAPE_RE, '').replace(/\r\n?/g, '\n');
  const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  const matched = lines.filter((line) => FAILURE_LINE_RE.test(line)).slice(0, 24);
  const selected = (matched.length > 0 ? matched : lines.slice(-12)).join('\n').slice(0, 2048);
  const normalized = selected
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|ns|s)\b/gi, '<dur>')
    .replace(/\b(pass|fail|passed|failed|skipped|errors?|failures?|found)\s+\d+\b/gi, '$1 <n>')
    .replace(/\b\d+\s+(passed|failed|skipped|errors?|failures?)\b/gi, '<n> $1')
    .replace(/\b[0-9a-f]{8,64}\b/gi, '<hex>')
    .replace(/\bwah-[a-z0-9-]+\b/gi, '<tmp>')
    .replace(/\bpid[=: ]+\d+\b/gi, 'pid=<pid>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return undefined;
  return createHash('sha256').update(normalized).digest('hex');
}

export function extractRunawayProgressSignal({ toolName, success, result, error } = {}) {
  if (typeof success !== 'boolean') return {};
  const normalizedTool = normalizeToolName(toolName);
  const rawDetail = success ? result : (typeof error === 'string' ? error : error?.message ?? result);
  const text = extractOutcomeText(rawDetail) || (!success ? extractOutcomeText(result) : '');
  const signal = {};

  if (success) {
    if (MILESTONE_TOOL_RE.test(normalizedTool)) {
      signal.progressKind = 'git_commit_or_pr';
    } else if (VERIFICATION_TOOL_RE.test(normalizedTool)) {
      if (GIT_COMMIT_OUT_RE.test(text) || GITHUB_ITEM_URL_RE.test(text) || GIT_PUSH_OUT_RE.test(text)) {
        signal.progressKind = 'git_commit_or_pr';
      }
      const fc = extractFailureCount(text, true);
      if (fc === 0) {
        signal.failureCount = 0;
        if (!signal.progressKind && TEST_PASS_RE.test(text)) signal.progressKind = 'test_pass';
      }
    } else if (FILE_MUTATING_TOOL_RE.test(normalizedTool)) {
      signal.progressKind = 'file_change';
    } else if (ORCHESTRATION_TOOL_RE.test(normalizedTool)) {
      signal.progressKind = 'orchestration_query';
    }
    return signal;
  }

  const failureCount = extractFailureCount(text, false);
  if (failureCount !== undefined) signal.failureCount = failureCount;
  const failureFingerprint = fingerprintFailureText(text);
  if (failureFingerprint) signal.failureFingerprint = failureFingerprint;
  return signal;
}

export function hasRunawayOutcome(outcome) {
  return Boolean(outcome && (
    outcome.outcomeHash
    || outcome.progressKind
    || outcome.failureFingerprint
    || outcome.failureCount !== undefined
  ));
}

export function fingerprintRunawayOutcome(success, result, error, { toolName } = {}) {
  if (typeof success !== 'boolean') return {};
  const outcomeKind = success ? 'success' : 'error';
  const detail = success ? result : typeof error === 'string' ? error : error?.message ?? result;
  const outcomeHash = !success && detail === '' ? undefined : fingerprint(detail);
  const signal = extractRunawayProgressSignal({ toolName, success, result, error });
  return {
    outcomeKind,
    ...(outcomeHash ? { outcomeHash } : {}),
    ...signal,
  };
}

export function detectLoop(window) {
  const last = window.at(-1);
  if (!last.outcomeHash || last.argsHash === null || !last.toolName) return;
  const actionError = last.outcomeKind === 'error';
  const same = (left, right) => left?.toolName === right?.toolName && left?.argsHash === right?.argsHash
    && left?.outcomeKind === right?.outcomeKind && left?.outcomeHash === right?.outcomeHash;
  for (let period = 1; period <= 4; period += 1) {
    const cycle = window.slice(-period);
    if (period > 1 && cycle.some((entry) => !entry.toolName || !entry.argsHash || !entry.outcomeHash)) continue;
    if (period === 1 && !actionError && !last.argsHash) continue;
    let count = 1;
    for (let end = window.length - period; end >= period; end -= period) {
      if (!cycle.every((entry, index) => same(entry, window[end - period + index]))) break;
      count += 1;
    }
    if (count < 3) continue;
    const parts = cycle.map(({ toolName, argsHash, outcomeKind, outcomeHash }) => `${toolName}:${argsHash}:${outcomeKind}:${outcomeHash}`);
    // Phase shifts (A-B versus B-A) are the same periodic cycle.
    const key = parts.map((_, i) => parts.slice(i).concat(parts.slice(0, i)).join('|')).sort()[0];
    return {
      key, count, limit: period === 1 && actionError ? 5 : 4,
      code: period > 1 ? 'doom_loop_periodic_cycle' : actionError ? 'doom_loop_action_error' : 'doom_loop_identical_observation',
      description: period > 1 ? `${period} 步工具序列已完整重复 ${count} 轮`
        : `${last.toolName} ${actionError ? '连续返回同一错误' : '以相同输入返回同一结果'} ${count} 次`,
    };
  }
}
