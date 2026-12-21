import { createHash } from 'node:crypto';
import { isTurnLifecycleToolName } from './policy.mjs';
import { safeToolIdentifier } from './tool-telemetry.mjs';

export const DEFAULT_TURN_TOOL_CALL_WARN = 150;
export const DEFAULT_TURN_TOOL_CALL_CAP = 300;
export const DEFAULT_TURN_CONTEXT_TOKEN_WARN = 140_000;
export const DEFAULT_TURN_CONTEXT_TOKEN_CAP = 180_000;
export const DEFAULT_TURN_API_CALL_WARN = 45;
export const DEFAULT_TURN_API_CALL_CAP = 60;
export const DEFAULT_SUBAGENT_STEP_WARN = 80;
export const DEFAULT_SUBAGENT_STEP_CAP = 200;
export const DEFAULT_CRITIC_SUBAGENT_STEP_WARN = 60;
export const DEFAULT_CRITIC_SUBAGENT_STEP_CAP = 160;
export const DEFAULT_CRITIC_ROUND_WARN = 3;
export const DEFAULT_CRITIC_ROUND_CAP = 0;

const MAX_ALERTS = 8;
const MAX_TRACKED_SUBAGENTS = 64;
const MAX_TRACKED_ROOT_TOOL_IDS = 2048;
const WINDOW_SIZE = 20;
const MAX_PATTERNS = 64;
const MAX_FINGERPRINT_CHARS = 32_768;
const WRAPUP_GRACE_MS = 15_000;
const WRAPUP_GRACE_ATTEMPTS = 2;
const WRAPUP_INSTRUCTION = 'Stop calling exploratory or write tools. Return your final summary or structured verdict now, including any unresolved limits.';
const VOLATILE_KEY = /^(?:(?:tool_?)?call_?id|request_?id|timestamp|traceparent|tracestate|trace_?id|span_?id)$/i;
const CRITIC_SUBAGENT_RE = /(?:^|[^a-z])(?:critic|code[-_ ]?review(?:er)?|security[-_ ]?review(?:er)?)(?:[^a-z]|$)/i;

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

export function fingerprintRunawayOutcome(success, result, error) {
  if (typeof success !== 'boolean') return {};
  const outcomeKind = success ? 'success' : 'error';
  const detail = success ? result : typeof error === 'string' ? error : error?.message ?? result;
  return { outcomeKind, outcomeHash: !success && detail === '' ? undefined : fingerprint(detail) };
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
  contextTokenWarn,
  contextTokenCap,
  apiCallWarn,
  apiCallCap,
  subagentStepWarn,
  subagentStepCap,
  criticSubagentStepWarn,
  criticSubagentStepCap,
  criticRoundWarn,
  criticRoundCap,
} = {}) {
  return {
    toolCallWarn: parseBudget(toolCallWarn ?? env?.HUB_TURN_TOOL_CALL_WARN, DEFAULT_TURN_TOOL_CALL_WARN),
    toolCallCap: parseBudget(toolCallCap ?? env?.HUB_TURN_TOOL_CALL_CAP, DEFAULT_TURN_TOOL_CALL_CAP),
    contextTokenWarn: parseBudget(contextTokenWarn ?? env?.HUB_TURN_CONTEXT_TOKEN_WARN, DEFAULT_TURN_CONTEXT_TOKEN_WARN),
    contextTokenCap: parseBudget(contextTokenCap ?? env?.HUB_TURN_CONTEXT_TOKEN_CAP, DEFAULT_TURN_CONTEXT_TOKEN_CAP),
    apiCallWarn: parseBudget(apiCallWarn ?? env?.HUB_TURN_API_CALL_WARN, DEFAULT_TURN_API_CALL_WARN),
    apiCallCap: parseBudget(apiCallCap ?? env?.HUB_TURN_API_CALL_CAP, DEFAULT_TURN_API_CALL_CAP),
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
  let turnApiCalls = 0;
  let peakContextTokens = 0;
  let contextTokenWarned = false;
  let apiCallWarned = false;
  let criticRounds = 0;
  let maxSubagentSteps = 0;
  let maxCriticSubagentSteps = 0;
  let criticRoundWarned = false;
  let wrapup = null;
  let wrapupAttempts = 0;
  let wrapupDeadline = 0;
  let wrapupNotice;
  let breach = null;
  let latestAlert = null;
  const alerts = [];
  const newScope = (label) => ({ label, steps: 0, sequence: 0, warned: false, started: false, ids: new Map(),
    waiting: [], window: [], patterns: new Map(), notice: undefined });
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

  const enterWrapup = (scope, details, description, abortCode, loop = false) => {
    wrapup = { ...details, abortCode, description, loop };
    wrapupDeadline = now() + WRAPUP_GRACE_MS;
    return emitWarning(scope, {
      ...details, stage: 'wrapup', severity: 'warning',
      label: `${loop ? '重复工具循环' : '运行预算上限'}：${description}，已请求停止工具调用并输出结论。`,
    }, WRAPUP_INSTRUCTION);
  };

  const countWrapupAttempt = (callId, key) => {
    if (breach) return breach;
    const id = callId && JSON.stringify([key, callId]);
    if (id && graceIds.has(id)) return null;
    if (id) remember(graceIds, id, true, WRAPUP_GRACE_ATTEMPTS + 1);
    // Only renewed tool activity exhausts the grace period, not time spent writing the final answer.
    if (++wrapupAttempts <= WRAPUP_GRACE_ATTEMPTS && now() < wrapupDeadline) return null;
    const { abortCode, description, loop, count, limit, subagentLabel } = wrapup;
    breach = {
      code: abortCode, stage: 'breach', severity: 'error', count, limit,
      ...(subagentLabel ? { subagentLabel } : {}),
      label: `${loop ? '重复工具循环熔断' : '运行预算熔断'}：${description}，收尾后仍在调用工具，已中止本轮。`,
    };
    recordAlert(breach);
    onBreach?.(breach);
    return breach;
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
      const { toolName, argsHash, outcomeHash, outcomeKind, sequence } = scope.waiting.shift();
      scope.window.push({ toolName, argsHash, outcomeKind, outcomeHash });
      if (scope.window.length > WINDOW_SIZE) scope.window.shift();
      const loop = detectLoop(scope.window);
      if (!loop) continue;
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
        alert = enterWrapup(scope, { ...details, code: `${code}_wrapup` }, description, `${code}_abort`, true);
      }
    }
    return alert;
  };

  const observeStart = (scope, key, name, callId, argsHash) => {
    if (breach || isTurnLifecycleToolName(name)) return false;
    const toolName = safeToolIdentifier(typeof name === 'string' ? name.trim().toLowerCase() : '');
    if (callId && scope.ids.has(callId)) {
      const pending = scope.waiting.find((entry) => entry.callId === callId && !entry.finished);
      if (pending) {
        pending.toolName ||= toolName;
        if (pending.argsHash === undefined) pending.argsHash = argsHash;
      }
      return false;
    }
    if (callId) remember(scope.ids, callId, true, scope === root ? MAX_TRACKED_ROOT_TOOL_IDS : WINDOW_SIZE * 2);
    if (wrapup) {
      countWrapupAttempt(callId, key);
      return false;
    }
    scope.waiting.push({ callId, toolName, argsHash, finished: !callId, sequence: ++scope.sequence });
    if (scope.waiting.length > WINDOW_SIZE) {
      scope.waiting.shift();
      scope.window.length = 0; // A missing result must not join two otherwise unrelated sequences.
    }
    flushObservations(scope);
    return true;
  };

  const observeRootToolStart = (toolName, callId, argsHash) => {
    if (!observeStart(root, '', toolName, subKey(callId), argsHash)) return null;
    rootToolCalls += 1;
    if (wrapup) return null;
    const { toolCallWarn, toolCallCap } = budgets;
    const alert = budgetAlert(root, 'tool_call', rootToolCalls, toolCallWarn, toolCallCap, '本轮工具调用次数',
      rootToolCalls >= toolCallCap, rootToolCalls >= toolCallWarn, !root.warned);
    if (alert) root.warned = true;
    return alert;
  };

  const observeToolFinish = ({ callId, argsHash, outcomeKind, outcomeHash, subId } = {}) => {
    if (wrapup || !subKey(callId)) return null;
    const scope = subId ? subagents.get(subKey(subId)) : root;
    const entry = scope?.waiting.find((item) => item.callId === callId && !item.finished);
    if (!entry) return null;
    if (entry.argsHash === undefined) entry.argsHash = argsHash;
    Object.assign(entry, { finished: true, outcomeKind, outcomeHash });
    return flushObservations(scope);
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
    if (steps <= scope.steps || !observeStart(scope, key, toolName, key ? subKey(event.callId) : '', event.argsHash)) return null;
    scope.steps = steps;
    maxSubagentSteps = Math.max(steps, maxSubagentSteps);
    if (isCritic) maxCriticSubagentSteps = Math.max(steps, maxCriticSubagentSteps);
    if (wrapup) return null;
    const warn = isCritic ? budgets.criticSubagentStepWarn : budgets.subagentStepWarn;
    const cap = isCritic ? budgets.criticSubagentStepCap : budgets.subagentStepCap;
    const alert = budgetAlert(scope, isCritic ? 'critic_subagent_step' : 'subagent_step', steps, warn, cap,
      `子代理 ${scope.label} 的工具步数`, steps >= cap, steps >= warn, !scope.warned);
    if (alert) scope.warned = true;
    return alert;
  };

  const observeApiUsage = ({ currentTokens, inputTokens, apiCalls = 0 } = {}) => {
    const safeCurrent = Number.isSafeInteger(currentTokens) && currentTokens > 0 ? currentTokens : 0;
    const safeInput = Number.isSafeInteger(inputTokens) && inputTokens > 0 ? inputTokens : 0;
    const safeCalls = Number.isSafeInteger(apiCalls) && apiCalls > 0 ? apiCalls : 0;
    if (safeCurrent > peakContextTokens) peakContextTokens = safeCurrent;
    if (safeInput > peakContextTokens) peakContextTokens = safeInput;
    if (safeCalls > 0) turnApiCalls += safeCalls;
    if (breach || wrapup) return null;
    const { contextTokenWarn, contextTokenCap, apiCallWarn, apiCallCap } = budgets;
    if (contextTokenCap > 0 && peakContextTokens >= contextTokenCap) {
      return enterWrapup(root, { code: 'context_token_cap_wrapup', count: peakContextTokens, limit: contextTokenCap },
        `本轮上下文体积达到硬封顶（${peakContextTokens}/${contextTokenCap} tokens）`, 'context_token_cap');
    }
    if (apiCallCap > 0 && turnApiCalls >= apiCallCap) {
      return enterWrapup(root, { code: 'api_call_cap_wrapup', count: turnApiCalls, limit: apiCallCap },
        `本轮 API 调用次数达到硬封顶（${turnApiCalls}/${apiCallCap}）`, 'api_call_cap');
    }
    if (!contextTokenWarned && contextTokenWarn > 0 && peakContextTokens >= contextTokenWarn) {
      contextTokenWarned = true;
      return emitWarning(root, {
        code: 'context_token_warn', stage: 'nudge', severity: 'warning', count: peakContextTokens, limit: contextTokenWarn,
        label: `上下文预算提醒：当前上下文已达 ${peakContextTokens} tokens（硬封顶 ${contextTokenCap || contextTokenWarn}），请尽快收口或输出精简 Handover Snapshot。`,
      }, 'Context is approaching the hard cap. Wrap up or prepare a compact handover snapshot now.');
    }
    if (!apiCallWarned && apiCallWarn > 0 && turnApiCalls >= apiCallWarn) {
      apiCallWarned = true;
      return emitWarning(root, {
        code: 'api_call_warn', stage: 'nudge', severity: 'warning', count: turnApiCalls, limit: apiCallWarn,
        label: `调用预算提醒：本轮 API 调用已达 ${turnApiCalls} 次（硬封顶 ${apiCallCap || apiCallWarn}），请尽快收口或输出精简 Handover Snapshot。`,
      }, 'API calls are approaching the hard cap. Wrap up or prepare a compact handover snapshot now.');
    }
    return null;
  };

  return {
    budgets,
    observeRootToolStart,
    observeToolFinish,
    observeSubagentEvent,
    observeApiUsage,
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
      return WRAPUP_INSTRUCTION;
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
        turnApiCalls,
        peakContextTokens,
        maxSubagentSteps,
        maxCriticSubagentSteps,
        criticRounds,
      },
    }),
  };
}
