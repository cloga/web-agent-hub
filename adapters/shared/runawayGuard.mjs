import { createHash } from 'node:crypto';
import { isTurnLifecycleToolName } from './policy.mjs';
import { safeToolIdentifier } from './tool-telemetry.mjs';

export const DEFAULT_TURN_TOOL_CALL_WARN = 150;
export const DEFAULT_TURN_TOOL_CALL_CAP = 300;
export const DEFAULT_SUBAGENT_STEP_WARN = 80;
export const DEFAULT_SUBAGENT_STEP_CAP = 200;
export const DEFAULT_CRITIC_SUBAGENT_STEP_WARN = 60;
export const DEFAULT_CRITIC_SUBAGENT_STEP_CAP = 160;
export const DEFAULT_CRITIC_ROUND_WARN = 3;
export const DEFAULT_CRITIC_ROUND_CAP = 0;
export const DEFAULT_PROGRESS_LEASE_WINDOW = 50;
export const DEFAULT_PROGRESS_LEASE_MAX_ZERO_WINDOWS = 3;
export const DEFAULT_CONVERGENCE_WINDOW_LIMIT = 3;

const MAX_ALERTS = 8;
const MAX_TRACKED_SUBAGENTS = 64;
const MAX_TRACKED_ROOT_TOOL_IDS = 2048;
const WINDOW_SIZE = 20;
const MAX_PATTERNS = 64;
const MAX_FINGERPRINT_CHARS = 32_768;
const MAX_OUTCOME_TEXT_CHARS = 16_384;
const WRAPUP_GRACE_MS = 15_000;
const WRAPUP_GRACE_ATTEMPTS = 2;
const WRAPUP_INSTRUCTION = 'Stop calling exploratory or write tools. Return your final summary or structured verdict now, including any unresolved limits.';
const CHECKPOINT_WRAPUP_INSTRUCTION = 'Soft-brake checkpoint reached. Stop exploratory or rework tool calls. Preserve or commit verified incremental work if safe, then return a concise checkpoint summary with: (1) completed work, (2) the concrete blocker or non-converging failure, and (3) the minimum unblock condition or next step.';
const VOLATILE_KEY = /^(?:(?:tool_?)?call_?id|request_?id|timestamp|traceparent|tracestate|trace_?id|span_?id)$/i;
const CRITIC_SUBAGENT_RE = /(?:^|[^a-z])(?:critic|code[-_ ]?review(?:er)?|security[-_ ]?review(?:er)?)(?:[^a-z]|$)/i;
const FILE_MUTATING_TOOL_RE = /^(?:edit|create|apply_patch|patch|write|write_file|create_file|delete_file|str_replace|str_replace_editor|replace_string_in_file|multi_replace_string_in_file|insert_edit_into_file|edit_file|update_file)$/;
const VERIFICATION_TOOL_RE = /^(?:powershell|pwsh|bash|shell|sh|zsh|cmd|terminal|run_in_terminal|run_command|exec|execute|run_tests|test|build|lint)$/;
const MILESTONE_TOOL_RE = /^(?:create_pull_request|create_issue|merge_pull_request|git_commit|git_push)$/;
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

function normalizeToolName(toolName) {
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

function remember(map, key, value, limit) {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

function detectLoop(window) {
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

function parseBudget(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) return fallback;
  return num;
}

export function isCriticSubagentLabel(label) {
  return CRITIC_SUBAGENT_RE.test(String(label || '').trim());
}

function sanitizeSubagentLabel(label) {
  return String(label || 'subagent')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48) || 'subagent';
}

export function resolveRunawayBudgets({
  env = process.env,
  toolCallWarn,
  toolCallCap,
  subagentStepWarn,
  subagentStepCap,
  criticSubagentStepWarn,
  criticSubagentStepCap,
  criticRoundWarn,
  criticRoundCap,
  progressLeaseWindow,
  progressLeaseMaxZeroWindows,
  convergenceWindowLimit,
} = {}) {
  return {
    toolCallWarn: parseBudget(toolCallWarn ?? env?.HUB_TURN_TOOL_CALL_WARN, DEFAULT_TURN_TOOL_CALL_WARN),
    toolCallCap: parseBudget(toolCallCap ?? env?.HUB_TURN_TOOL_CALL_CAP, DEFAULT_TURN_TOOL_CALL_CAP),
    subagentStepWarn: parseBudget(subagentStepWarn ?? env?.HUB_SUBAGENT_STEP_WARN, DEFAULT_SUBAGENT_STEP_WARN),
    subagentStepCap: parseBudget(subagentStepCap ?? env?.HUB_SUBAGENT_STEP_CAP, DEFAULT_SUBAGENT_STEP_CAP),
    criticSubagentStepWarn: parseBudget(
      criticSubagentStepWarn ?? env?.HUB_CRITIC_SUBAGENT_STEP_WARN,
      DEFAULT_CRITIC_SUBAGENT_STEP_WARN,
    ),
    criticSubagentStepCap: parseBudget(
      criticSubagentStepCap ?? env?.HUB_CRITIC_SUBAGENT_STEP_CAP,
      DEFAULT_CRITIC_SUBAGENT_STEP_CAP,
    ),
    criticRoundWarn: parseBudget(criticRoundWarn ?? env?.HUB_CRITIC_ROUND_WARN, DEFAULT_CRITIC_ROUND_WARN),
    criticRoundCap: parseBudget(criticRoundCap ?? env?.HUB_CRITIC_ROUND_CAP, DEFAULT_CRITIC_ROUND_CAP),
    progressLeaseWindow: parseBudget(
      progressLeaseWindow ?? env?.HUB_PROGRESS_LEASE_WINDOW,
      DEFAULT_PROGRESS_LEASE_WINDOW,
    ),
    progressLeaseMaxZeroWindows: parseBudget(
      progressLeaseMaxZeroWindows ?? env?.HUB_PROGRESS_LEASE_MAX_ZERO_WINDOWS,
      DEFAULT_PROGRESS_LEASE_MAX_ZERO_WINDOWS,
    ),
    convergenceWindowLimit: parseBudget(
      convergenceWindowLimit ?? env?.HUB_CONVERGENCE_WINDOW_LIMIT,
      DEFAULT_CONVERGENCE_WINDOW_LIMIT,
    ),
  };
}

export function createTurnRunawayGuard({
  env = process.env,
  onWarn,
  onNudge,
  onBreach,
  now = () => performance.now(),
  ...budgetOverrides
} = {}) {
  const budgets = resolveRunawayBudgets({ env, ...budgetOverrides });
  let rootToolCalls = 0;
  let criticRounds = 0;
  let maxSubagentSteps = 0;
  let maxCriticSubagentSteps = 0;
  let leaseRenewals = 0;
  let maxZeroProgressWindows = 0;
  let nonConvergingStreaks = 0;
  let checkpointsEmitted = 0;
  let criticRoundWarned = false;
  let wrapup = null;
  let wrapupAttempts = 0;
  let wrapupDeadline = 0;
  let wrapupNotice;
  let breach = null;
  let latestAlert = null;
  const alerts = [];
  const newScope = (label) => ({
    label, steps: 0, sequence: 0, warned: false, started: false, ids: new Map(),
    waiting: [], window: [], patterns: new Map(), notice: undefined,
    leaseCalls: 0, zeroProgressWindows: 0, leaseNudged: false, lastProgressSignature: '',
    convergence: { fingerprint: '', minFailureCount: Infinity, streak: 0, nudged: false },
  });
  const root = newScope('');
  const subagents = new Map();
  const graceIds = new Map();
  const subKey = (id) => typeof id === 'string' && id.length <= 256 ? id : '';
  const getScope = (key, label) => {
    if (!key) return root;
    if (!subagents.has(key)) remember(subagents, key, newScope(label), MAX_TRACKED_SUBAGENTS);
    return subagents.get(key);
  };

  const recordAlert = (alert) => {
    latestAlert = alert;
    if (alerts.length >= MAX_ALERTS) alerts.shift();
    alerts.push(alert);
  };

  const emitWarning = (scope, alert, instruction) => {
    const notice = `${alert.label} ${instruction}`;
    if (alert.stage === 'wrapup') wrapupNotice = notice;
    else scope.notice = scope.notice ? `${scope.notice}\n\n${notice}`.slice(-1024) : notice;
    recordAlert(alert);
    onWarn?.(alert);
    onNudge?.(alert);
    return alert;
  };

  const enterWrapup = (scope, details, description, abortCode, { loop = false, checkpointReason = '' } = {}) => {
    const isCheckpoint = Boolean(checkpointReason);
    const checkpoint = isCheckpoint ? {
      reason: checkpointReason,
      action: 'commit_incremental_and_report_blocker',
      requiredFields: ['completed_work', 'concrete_blocker', 'next_step'],
      graceAttempts: WRAPUP_GRACE_ATTEMPTS,
      graceMs: WRAPUP_GRACE_MS,
    } : undefined;
    if (isCheckpoint) checkpointsEmitted += 1;
    const instruction = isCheckpoint ? CHECKPOINT_WRAPUP_INSTRUCTION : WRAPUP_INSTRUCTION;
    const prefix = checkpointReason === 'progress_lease'
      ? '进展租约软刹车'
      : checkpointReason === 'non_converging_rework'
        ? '非收敛返工软刹车'
        : loop
          ? '重复工具循环'
          : '运行预算上限';
    wrapup = { ...details, abortCode, description, loop, checkpointReason, instruction };
    wrapupDeadline = now() + WRAPUP_GRACE_MS;
    return emitWarning(scope, {
      ...details,
      stage: 'wrapup',
      severity: 'warning',
      ...(checkpoint ? { checkpoint } : {}),
      label: isCheckpoint
        ? `${prefix}：${description}，已触发检查点收尾，请保留增量成果并回报具体阻塞点。`
        : `${prefix}：${description}，已请求停止工具调用并输出结论。`,
    }, instruction);
  };

  const countWrapupAttempt = (callId, key) => {
    if (breach) return breach;
    const id = callId && JSON.stringify([key, callId]);
    if (id && graceIds.has(id)) return null;
    if (id) remember(graceIds, id, true, WRAPUP_GRACE_ATTEMPTS + 1);
    // Only renewed tool activity exhausts the grace period, not time spent writing the final answer.
    if (++wrapupAttempts <= WRAPUP_GRACE_ATTEMPTS && now() < wrapupDeadline) return null;
    const { abortCode, description, loop, checkpointReason, count, limit, subagentLabel } = wrapup;
    const prefix = checkpointReason === 'progress_lease'
      ? '进展租约熔断'
      : checkpointReason === 'non_converging_rework'
        ? '非收敛返工熔断'
        : loop
          ? '重复工具循环熔断'
          : '运行预算熔断';
    breach = {
      code: abortCode, stage: 'breach', severity: 'error', count, limit,
      ...(subagentLabel ? { subagentLabel } : {}),
      label: `${prefix}：${description}，收尾后仍在调用工具，已中止本轮。`,
    };
    recordAlert(breach);
    onBreach?.(breach);
    return breach;
  };

  const renewLease = (scope) => {
    scope.leaseCalls = 0;
    scope.zeroProgressWindows = 0;
    scope.leaseNudged = false;
    leaseRenewals += 1;
  };

  const closeLeaseWindow = (scope) => {
    const { progressLeaseWindow, progressLeaseMaxZeroWindows } = budgets;
    if (wrapup || progressLeaseWindow <= 0 || progressLeaseMaxZeroWindows <= 0) return null;
    scope.leaseCalls = 0;
    scope.zeroProgressWindows += 1;
    maxZeroProgressWindows = Math.max(maxZeroProgressWindows, scope.zeroProgressWindows);
    const sub = scope.label ? { subagentLabel: scope.label } : {};
    const who = scope.label ? `子代理 ${scope.label}` : '本轮执行';
    if (scope.zeroProgressWindows >= progressLeaseMaxZeroWindows) {
      return enterWrapup(
        scope,
        { code: 'progress_lease_wrapup', count: scope.zeroProgressWindows, limit: progressLeaseMaxZeroWindows, ...sub },
        `${who}连续 ${scope.zeroProgressWindows} 个窗口（每窗 ${progressLeaseWindow} 次调用）无客观进展`,
        'progress_lease_abort',
        { checkpointReason: 'progress_lease' },
      );
    }
    const nudgeAt = Math.max(1, progressLeaseMaxZeroWindows - 1);
    if (scope.zeroProgressWindows >= nudgeAt && !scope.leaseNudged) {
      scope.leaseNudged = true;
      return emitWarning(scope, {
        code: 'progress_lease_nudge',
        stage: 'nudge',
        severity: 'warning',
        count: scope.zeroProgressWindows,
        limit: progressLeaseMaxZeroWindows,
        ...sub,
        label: `进展租约提醒：${who}已连续 ${scope.zeroProgressWindows}/${progressLeaseMaxZeroWindows} 个窗口无客观进展。`,
      }, 'Produce verifiable progress (meaningful code edit, passing check, or commit) or prepare to summarize the concrete blocker.');
    }
    return null;
  };

  const evaluateProgressAndConvergence = (scope, entry) => {
    const { toolName, argsHash, outcomeKind, outcomeHash, progressKind, failureCount, failureFingerprint, explicitConvergence } = entry;
    if (outcomeKind === 'success' && (failureCount === 0 || progressKind === 'test_pass')) {
      scope.convergence = { fingerprint: '', minFailureCount: Infinity, streak: 0, nudged: false };
      renewLease(scope);
      return null;
    }
    if (progressKind) {
      const sig = `${progressKind}:${toolName || ''}:${argsHash || ''}:${outcomeHash || ''}`;
      if (progressKind !== 'file_change' || sig !== scope.lastProgressSignature) {
        scope.lastProgressSignature = sig;
        renewLease(scope);
      }
      return null;
    }
    if (failureFingerprint && (outcomeKind === 'error' || (Number.isSafeInteger(failureCount) && failureCount > 0))) {
      const eligible = Boolean(
        explicitConvergence
        || VERIFICATION_TOOL_RE.test(toolName || '')
        || (Number.isSafeInteger(failureCount) && failureCount > 1),
      );
      if (!eligible) return null;
      const count = Number.isSafeInteger(failureCount) && failureCount > 0 ? failureCount : 1;
      const conv = scope.convergence;
      if (conv.fingerprint === failureFingerprint) {
        if (count < conv.minFailureCount) {
          conv.minFailureCount = count;
          conv.streak = 1;
          conv.nudged = false;
          renewLease(scope);
          return null;
        }
        conv.streak += 1;
        nonConvergingStreaks = Math.max(nonConvergingStreaks, conv.streak);
        const { convergenceWindowLimit } = budgets;
        if (convergenceWindowLimit <= 0) return null;
        const sub = scope.label ? { subagentLabel: scope.label } : {};
        const who = scope.label ? `子代理 ${scope.label}` : '本轮执行';
        if (conv.streak >= convergenceWindowLimit) {
          return enterWrapup(
            scope,
            { code: 'non_converging_rework_wrapup', count: conv.streak, limit: convergenceWindowLimit, ...sub },
            `${who}连续 ${conv.streak} 次出现相同失败指纹且失败数未收敛`,
            'non_converging_rework_abort',
            { checkpointReason: 'non_converging_rework' },
          );
        }
        const nudgeAt = Math.max(2, convergenceWindowLimit - 1);
        if (conv.streak >= nudgeAt && !conv.nudged) {
          conv.nudged = true;
          return emitWarning(scope, {
            code: 'non_converging_rework_nudge',
            stage: 'nudge',
            severity: 'warning',
            count: conv.streak,
            limit: convergenceWindowLimit,
            ...sub,
            label: `非收敛返工提醒：${who}已连续 ${conv.streak}/${convergenceWindowLimit} 次命中相同失败指纹且失败数未下降。`,
          }, 'Failure fingerprint repeated without decreasing failure count. Change root-cause strategy instead of repeating similar rework.');
        }
      } else {
        scope.convergence = { fingerprint: failureFingerprint, minFailureCount: count, streak: 1, nudged: false };
      }
    }
    return null;
  };

  const budgetAlert = (scope, code, count, warnLimit, capLimit, what, capExceeded, warnExceeded, warnOnce = true) => {
    const sub = scope.label ? { subagentLabel: scope.label } : {};
    if (capLimit > 0 && capExceeded) {
      return enterWrapup(scope, { code: `${code}_cap_wrapup`, count, limit: capLimit, ...sub },
        `${what}达到安全上限（${count}/${capLimit}）`, `${code}_cap`);
    }
    if (warnOnce && warnLimit > 0 && warnExceeded) {
      return emitWarning(scope, {
        code: `${code}_warn`, stage: 'nudge', severity: 'warning', count, limit: warnLimit, ...sub,
        label: `运行预算告警：${what}已达 ${count}（提醒阈值 ${warnLimit}），尚未判定为循环。`,
      }, 'Avoid unnecessary tool calls and summarize when you have enough evidence.');
    }
    return null;
  };

  const flushObservations = (scope) => {
    let alert = null;
    while (scope.waiting[0]?.finished && !wrapup) {
      const entry = scope.waiting.shift();
      const { toolName, argsHash, outcomeHash, outcomeKind, sequence } = entry;
      scope.window.push({ toolName, argsHash, outcomeKind, outcomeHash });
      if (scope.window.length > WINDOW_SIZE) scope.window.shift();
      const loop = detectLoop(scope.window);
      if (loop) {
        const { code, count, limit, description, key } = loop;
        const details = { count, limit, ...(scope.label ? { subagentLabel: scope.label } : {}) };
        const nudgedAt = scope.patterns.get(key);
        if (nudgedAt === undefined) {
          remember(scope.patterns, key, scope.sequence, MAX_PATTERNS);
          alert = emitWarning(scope, {
            ...details, code: `${code}_nudge`, stage: 'nudge', severity: 'warning',
            label: `重复工具循环提醒：${description}。`,
          }, 'Do not repeat this pattern. Try a different approach, or summarize what you know.');
        } else if (count >= limit && sequence > nudgedAt) {
          alert = enterWrapup(scope, { ...details, code: `${code}_wrapup` }, description, `${code}_abort`, { loop: true });
        }
      }
      if (!wrapup) {
        const convAlert = evaluateProgressAndConvergence(scope, entry);
        if (convAlert) alert = convAlert;
      }
      if (!wrapup && scope.waiting.length === 0 && budgets.progressLeaseWindow > 0 && budgets.progressLeaseMaxZeroWindows > 0
        && scope.leaseCalls >= budgets.progressLeaseWindow) {
        const leaseAlert = closeLeaseWindow(scope);
        if (leaseAlert) alert = leaseAlert;
      }
    }
    return alert;
  };

  const observeStart = (scope, key, name, callId, argsHash) => {
    if (breach || isTurnLifecycleToolName(name)) return { counted: false, alert: null };
    const toolName = normalizeToolName(name);
    if (callId && scope.ids.has(callId)) {
      const pending = scope.waiting.find((entry) => entry.callId === callId && !entry.finished);
      if (pending) {
        pending.toolName ||= toolName;
        if (pending.argsHash === undefined) pending.argsHash = argsHash;
      }
      return { counted: false, alert: null };
    }
    if (callId) remember(scope.ids, callId, true, scope === root ? MAX_TRACKED_ROOT_TOOL_IDS : WINDOW_SIZE * 2);
    if (wrapup) {
      countWrapupAttempt(callId, key);
      return { counted: false, alert: null };
    }
    let startAlert = null;
    if (budgets.progressLeaseWindow > 0 && budgets.progressLeaseMaxZeroWindows > 0
      && scope.leaseCalls >= budgets.progressLeaseWindow) {
      startAlert = closeLeaseWindow(scope);
      if (wrapup) return { counted: false, alert: startAlert };
    }
    scope.leaseCalls += 1;
    scope.waiting.push({ callId, toolName, argsHash, finished: !callId, sequence: ++scope.sequence });
    if (scope.waiting.length > WINDOW_SIZE) {
      scope.waiting.shift();
      scope.window.length = 0; // A missing result must not join two otherwise unrelated sequences.
    }
    const flushAlert = flushObservations(scope);
    return { counted: true, alert: flushAlert || startAlert };
  };

  const observeRootToolStart = (toolName, callId, argsHash) => {
    const { counted, alert: startAlert } = observeStart(root, '', toolName, subKey(callId), argsHash);
    if (!counted) return startAlert;
    rootToolCalls += 1;
    if (wrapup) return startAlert;
    const { toolCallWarn, toolCallCap } = budgets;
    const alert = budgetAlert(root, 'tool_call', rootToolCalls, toolCallWarn, toolCallCap, '本轮工具调用次数',
      rootToolCalls >= toolCallCap, rootToolCalls >= toolCallWarn, !root.warned);
    if (alert) root.warned = true;
    return alert || startAlert;
  };

  const observeToolFinish = ({
    callId,
    toolName,
    argsHash,
    outcomeKind,
    outcomeHash,
    progressKind,
    failureCount,
    failureFingerprint,
    subId,
  } = {}) => {
    if (wrapup || !subKey(callId)) return null;
    const scope = subId ? subagents.get(subKey(subId)) : root;
    const entry = scope?.waiting.find((item) => item.callId === callId && !item.finished);
    if (!entry) return null;
    if (!entry.toolName && toolName) entry.toolName = normalizeToolName(toolName);
    if (entry.argsHash === undefined) entry.argsHash = argsHash;
    Object.assign(entry, {
      finished: true,
      outcomeKind,
      outcomeHash,
      ...(progressKind ? { progressKind } : {}),
      ...(failureCount !== undefined ? { failureCount } : {}),
      ...(failureFingerprint ? { failureFingerprint } : {}),
    });
    return flushObservations(scope);
  };

  const observeProgress = ({ kind, hash, failureCount, failureFingerprint, subId } = {}) => {
    if (breach || wrapup) return null;
    const key = subKey(subId);
    const scope = key ? subagents.get(key) : root;
    if (!scope) return null;
    return evaluateProgressAndConvergence(scope, {
      toolName: '',
      argsHash: hash,
      outcomeKind: failureFingerprint ? 'error' : 'success',
      outcomeHash: hash,
      progressKind: kind,
      failureCount,
      failureFingerprint,
      explicitConvergence: Boolean(failureFingerprint),
    });
  };

  const observeSubagentEvent = (event) => {
    if (breach || !event || typeof event !== 'object') return null;
    const { type, toolName } = event;
    const label = sanitizeSubagentLabel(event.label);
    const key = subKey(event.subId);
    if (type === 'tool_finish') return key ? observeToolFinish(event) : null;
    if (type === 'completed' || type === 'failed') {
      if (key) subagents.delete(key);
      return null;
    }
    if (type !== 'started' && type !== 'step') return null;
    const scope = getScope(key || label, label);
    const isCritic = typeof event.isCritic === 'boolean' ? event.isCritic : isCriticSubagentLabel(label);
    if (type === 'started') {
      if (scope.started && key) return null;
      scope.started = true;
      if (wrapup) return null;
      if (!isCritic) return null;
      criticRounds += 1;
      const { criticRoundWarn, criticRoundCap } = budgets;
      const alert = budgetAlert(scope, 'critic_round', criticRounds, criticRoundWarn, criticRoundCap,
        '本轮 Critic 子代理启动次数', criticRounds > criticRoundCap, criticRounds > criticRoundWarn, !criticRoundWarned);
      if (alert) criticRoundWarned = true;
      return alert;
    }
    const steps = Number.isSafeInteger(event.steps) ? event.steps : 0;
    if (steps <= scope.steps) return null;
    const { counted, alert: startAlert } = observeStart(scope, key, toolName, key ? subKey(event.callId) : '', event.argsHash);
    if (!counted) return startAlert;
    scope.steps = steps;
    maxSubagentSteps = Math.max(steps, maxSubagentSteps);
    if (isCritic) maxCriticSubagentSteps = Math.max(steps, maxCriticSubagentSteps);
    if (wrapup) return startAlert;
    const warn = isCritic ? budgets.criticSubagentStepWarn : budgets.subagentStepWarn;
    const cap = isCritic ? budgets.criticSubagentStepCap : budgets.subagentStepCap;
    const alert = budgetAlert(scope, isCritic ? 'critic_subagent_step' : 'subagent_step', steps, warn, cap,
      `子代理 ${scope.label} 的工具步数`, steps >= cap, steps >= warn, !scope.warned);
    if (alert) scope.warned = true;
    return alert || startAlert;
  };

  return {
    budgets,
    observeRootToolStart,
    observeToolFinish,
    observeProgress,
    observeSubagentEvent,
    takePendingNudge(subId = '') {
      if (breach) return;
      if (wrapup) {
        const notice = wrapupNotice;
        wrapupNotice = undefined;
        return notice;
      }
      const scope = subId ? subagents.get(subKey(subId)) : root;
      if (!scope) return;
      const notice = scope.notice;
      scope.notice = undefined;
      return notice;
    },
    denyToolForWrapup(toolName, callId, subId) {
      if (!wrapup || isTurnLifecycleToolName(toolName)) return;
      countWrapupAttempt(subKey(callId), subKey(subId));
      return wrapup.instruction || WRAPUP_INSTRUCTION;
    },
    isBreached: () => Boolean(breach),
    getLatestAlert: () => latestAlert,
    getBreach: () => breach,
    snapshot: () => ({
      latestAlert,
      alerts: [...alerts],
      breach,
      stats: {
        rootToolCalls,
        maxSubagentSteps,
        maxCriticSubagentSteps,
        criticRounds,
        leaseRenewals,
        maxZeroProgressWindows,
        nonConvergingStreaks,
        checkpointsEmitted,
      },
    }),
  };
}
