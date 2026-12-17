import { isTurnLifecycleToolName } from './policy.mjs';

export const DEFAULT_TURN_TOOL_CALL_WARN = 150;
export const DEFAULT_TURN_TOOL_CALL_CAP = 300;
export const DEFAULT_SUBAGENT_STEP_WARN = 40;
export const DEFAULT_SUBAGENT_STEP_CAP = 80;
export const DEFAULT_CRITIC_SUBAGENT_STEP_WARN = 25;
export const DEFAULT_CRITIC_SUBAGENT_STEP_CAP = 50;
export const DEFAULT_CRITIC_ROUND_WARN = 3;
export const DEFAULT_CRITIC_ROUND_CAP = 0;

const MAX_ALERTS = 8;
const MAX_TRACKED_SUBAGENTS = 64;
const MAX_TRACKED_ROOT_TOOL_IDS = 2048;
const CRITIC_SUBAGENT_RE = /(?:^|[^a-z])(?:critic|code[-_ ]?review(?:er)?|security[-_ ]?review(?:er)?)(?:[^a-z]|$)/i;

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
  };
}

export function createTurnRunawayGuard({
  env = process.env,
  onWarn,
  onBreach,
  ...budgetOverrides
} = {}) {
  const budgets = resolveRunawayBudgets({ env, ...budgetOverrides });
  let rootToolCalls = 0;
  let criticRounds = 0;
  let maxSubagentSteps = 0;
  let maxCriticSubagentSteps = 0;
  let rootWarned = false;
  let criticRoundWarned = false;
  let breach = null;
  let latestAlert = null;
  const alerts = [];
  const warnedSubagents = new Set();
  const seenRootToolIds = new Set();

  const recordAlert = (alert) => {
    latestAlert = alert;
    if (alerts.length < MAX_ALERTS) alerts.push(alert);
    else {
      alerts.shift();
      alerts.push(alert);
    }
  };

  const emitWarn = (alert) => {
    if (breach) return;
    recordAlert(alert);
    onWarn?.(alert);
  };

  const triggerBreach = (nextBreach) => {
    if (breach) return;
    breach = nextBreach;
    recordAlert(nextBreach);
    onBreach?.(nextBreach);
  };

  const observeRootToolStart = (toolName, callId = '') => {
    if (breach) return null;
    if (isTurnLifecycleToolName(String(toolName || ''))) return null;
    const normalizedId = typeof callId === 'string' ? callId.trim().slice(0, 256) : '';
    if (normalizedId) {
      if (seenRootToolIds.has(normalizedId)) return null;
      if (seenRootToolIds.size >= MAX_TRACKED_ROOT_TOOL_IDS) {
        seenRootToolIds.delete(seenRootToolIds.values().next().value);
      }
      seenRootToolIds.add(normalizedId);
    }
    rootToolCalls += 1;
    if (budgets.toolCallCap > 0 && rootToolCalls >= budgets.toolCallCap) {
      const next = {
        code: 'tool_call_cap',
        severity: 'error',
        count: rootToolCalls,
        limit: budgets.toolCallCap,
        label: `运行预算熔断：本轮工具调用已达 ${rootToolCalls}/${budgets.toolCallCap} 次上限，已自动中止以防空转。已修改文件与会话上下文均已保留，可直接发送指令继续。`,
      };
      triggerBreach(next);
      return next;
    }
    if (!rootWarned && budgets.toolCallWarn > 0 && rootToolCalls >= budgets.toolCallWarn) {
      rootWarned = true;
      const next = {
        code: 'tool_call_warn',
        severity: 'warning',
        count: rootToolCalls,
        limit: budgets.toolCallWarn,
        label: `运行预算告警：本轮工具调用已达 ${rootToolCalls} 次（阈值 ${budgets.toolCallWarn}），请留意是否进入长尾循环。`,
      };
      emitWarn(next);
      return next;
    }
    return null;
  };

  const observeSubagentEvent = (event) => {
    if (breach || !event || typeof event !== 'object') return null;
    const type = String(event.type || '');
    const safeLabel = sanitizeSubagentLabel(event.label);
    const subKey = String(event.subId || safeLabel).slice(0, 80);
    const isCritic = typeof event.isCritic === 'boolean' ? event.isCritic : isCriticSubagentLabel(safeLabel);

    if (type === 'started') {
      if (!isCritic) return null;
      criticRounds += 1;
      if (budgets.criticRoundCap > 0 && criticRounds > budgets.criticRoundCap) {
        const next = {
          code: 'critic_round_cap',
          severity: 'error',
          count: criticRounds,
          limit: budgets.criticRoundCap,
          subagentLabel: safeLabel,
          label: `运行预算熔断：本轮已第 ${criticRounds} 次启动 Critic 子代理（上限 ${budgets.criticRoundCap} 轮），已自动中止以防反复重审。已修改文件与会话上下文均已保留，可直接发送指令继续。`,
        };
        triggerBreach(next);
        return next;
      }
      if (!criticRoundWarned && budgets.criticRoundWarn > 0 && criticRounds > budgets.criticRoundWarn) {
        criticRoundWarned = true;
        const next = {
          code: 'critic_round_warn',
          severity: 'warning',
          count: criticRounds,
          limit: budgets.criticRoundWarn,
          subagentLabel: safeLabel,
          label: `运行预算告警：本轮已第 ${criticRounds} 次启动 Critic 子代理（超出 ${budgets.criticRoundWarn} 轮常规预算）。`,
        };
        emitWarn(next);
        return next;
      }
      return null;
    }

    if (type === 'step') {
      const stepCount = Number.isSafeInteger(event.steps) && event.steps > 0 ? event.steps : 0;
      if (!stepCount) return null;
      if (stepCount > maxSubagentSteps) maxSubagentSteps = stepCount;
      if (isCritic && stepCount > maxCriticSubagentSteps) maxCriticSubagentSteps = stepCount;

      const warnLimit = isCritic ? budgets.criticSubagentStepWarn : budgets.subagentStepWarn;
      const capLimit = isCritic ? budgets.criticSubagentStepCap : budgets.subagentStepCap;
      const warnCode = isCritic ? 'critic_subagent_step_warn' : 'subagent_step_warn';
      const capCode = isCritic ? 'critic_subagent_step_cap' : 'subagent_step_cap';

      if (capLimit > 0 && stepCount >= capLimit) {
        const next = {
          code: capCode,
          severity: 'error',
          count: stepCount,
          limit: capLimit,
          subagentLabel: safeLabel,
          label: `运行预算熔断：子代理 ${safeLabel} 已连续执行 ${stepCount}/${capLimit} 步，已自动中止以防空转。已修改文件与会话上下文均已保留，可直接发送指令继续。`,
        };
        triggerBreach(next);
        return next;
      }

      if (warnLimit > 0 && stepCount >= warnLimit && !warnedSubagents.has(subKey)) {
        if (warnedSubagents.size >= MAX_TRACKED_SUBAGENTS) {
          warnedSubagents.delete(warnedSubagents.values().next().value);
        }
        warnedSubagents.add(subKey);
        const next = {
          code: warnCode,
          severity: 'warning',
          count: stepCount,
          limit: warnLimit,
          subagentLabel: safeLabel,
          label: `运行预算告警：子代理 ${safeLabel} 已执行 ${stepCount} 步（阈值 ${warnLimit}），请留意是否陷入反复调试。`,
        };
        emitWarn(next);
        return next;
      }
    }
    return null;
  };

  return {
    budgets,
    observeRootToolStart,
    observeSubagentEvent,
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
      },
    }),
  };
}
