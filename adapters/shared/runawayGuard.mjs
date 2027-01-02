import { isTurnLifecycleToolName } from './policy.mjs';
import {
  SUBAGENT_ROLES,
  VERIFICATION_TOOL_RE,
  classifySubagentRole,
  detectLoop,
  extractRunawayProgressSignal,
  fingerprintRunawayArgs,
  fingerprintRunawayOutcome,
  hasRunawayOutcome,
  isCriticSubagentLabel,
  normalizeToolName,
  repeatedReadOrFailure,
  sanitizeSubagentLabel,
} from './runawayFingerprints.mjs';

export {
  SUBAGENT_ROLES,
  classifySubagentRole,
  extractRunawayProgressSignal,
  fingerprintRunawayArgs,
  fingerprintRunawayOutcome,
  hasRunawayOutcome,
  isCriticSubagentLabel,
};

export const DEFAULT_TURN_TOOL_CALL_WARN = 150;
export const DEFAULT_TURN_TOOL_CALL_CAP = 0;
export const DEFAULT_SUBAGENT_STEP_WARN = 80;
export const DEFAULT_SUBAGENT_STEP_CAP = 0;
export const DEFAULT_CRITIC_SUBAGENT_STEP_WARN = 60;
export const DEFAULT_CRITIC_SUBAGENT_STEP_CAP = 0;
export const DEFAULT_EXPLORE_SUBAGENT_STEP_WARN = 50;
export const DEFAULT_EXPLORE_SUBAGENT_STEP_CAP = 0;
export const DEFAULT_IMPLEMENTATION_SUBAGENT_STEP_WARN = 120;
export const DEFAULT_IMPLEMENTATION_SUBAGENT_STEP_CAP = 0;
export const DEFAULT_CRITIC_ROUND_WARN = 3;
export const DEFAULT_CRITIC_ROUND_CAP = 0;
export const DEFAULT_PROGRESS_LEASE_WINDOW = 50;
export const DEFAULT_PROGRESS_LEASE_MAX_ZERO_WINDOWS = 3;
export const DEFAULT_CONVERGENCE_WINDOW_LIMIT = 3;
export const DEFAULT_MAX_BUDGET_RENEWALS = 3;
export const DEFAULT_MAX_READONLY_LEASE_RENEWALS = 6;

const MAX_ALERTS = 8;
const MAX_TRACKED_SUBAGENTS = 64;
const MAX_TRACKED_ROOT_TOOL_IDS = 2048;
const MAX_SEEN_READONLY_TARGETS = 1024;
const WINDOW_SIZE = 20;
const MAX_PATTERNS = 64;
const WRAPUP_GRACE_MS = 15_000;
const WRAPUP_GRACE_ATTEMPTS = 2;
const VOICE_CODE_SEARCH_TOOLS = new Set(['grep', 'glob', 'read', 'read_file', 'view', 'find', 'rg', 'list_dir', 'list', 'search']);
const VOICE_CODE_SEARCH_WARN = 6;
const VOICE_READONLY_ROUTING = '本机代码/配置轻查请并行独立只读，取必要片段后直答；本机多文件只读深查用 start_background_research 异步提交即结束本轮；仅跨机或 Chief 台账诊断用 handoff_to_chief(scope="readonly", waitForReply=false)。';
const WRAPUP_INSTRUCTION = 'Stop calling exploratory or write tools. Return your final summary or structured verdict now as a concise Checkpoint handoff with: (1) completed work & verification status, (2) branch/worktree/PR links & key files, and (3) remaining items or concrete blocker & next step.';
const CHECKPOINT_WRAPUP_INSTRUCTION = 'Soft-brake checkpoint reached. Stop exploratory or rework tool calls. Preserve or commit verified incremental work if safe, then return a concise Checkpoint handoff with: (1) completed work & verification status, (2) branch/worktree/PR links & key files, and (3) concrete blocker or non-converging failure & next step.';

function remember(map, key, value, limit) {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

function parseBudget(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) return fallback;
  return num;
}

export function resolveRunawayBudgets({
  env = process.env,
  toolCallWarn,
  toolCallCap,
  subagentStepWarn,
  subagentStepCap,
  criticSubagentStepWarn,
  criticSubagentStepCap,
  exploreSubagentStepWarn,
  exploreSubagentStepCap,
  implementationSubagentStepWarn,
  implementationSubagentStepCap,
  criticRoundWarn,
  criticRoundCap,
  progressLeaseWindow,
  progressLeaseMaxZeroWindows,
  convergenceWindowLimit,
} = {}) {
  const resolvedSubagentStepWarn = parseBudget(subagentStepWarn ?? env?.HUB_SUBAGENT_STEP_WARN, DEFAULT_SUBAGENT_STEP_WARN);
  const resolvedSubagentStepCap = parseBudget(subagentStepCap ?? env?.HUB_SUBAGENT_STEP_CAP, DEFAULT_SUBAGENT_STEP_CAP);
  const fallbackRoleWarn = subagentStepWarn !== undefined ? resolvedSubagentStepWarn : null;
  const fallbackRoleCap = subagentStepCap !== undefined ? resolvedSubagentStepCap : null;
  return {
    toolCallWarn: parseBudget(toolCallWarn ?? env?.HUB_TURN_TOOL_CALL_WARN, DEFAULT_TURN_TOOL_CALL_WARN),
    toolCallCap: parseBudget(toolCallCap ?? env?.HUB_TURN_TOOL_CALL_CAP, DEFAULT_TURN_TOOL_CALL_CAP),
    subagentStepWarn: resolvedSubagentStepWarn,
    subagentStepCap: resolvedSubagentStepCap,
    criticSubagentStepWarn: parseBudget(
      criticSubagentStepWarn ?? env?.HUB_CRITIC_SUBAGENT_STEP_WARN,
      DEFAULT_CRITIC_SUBAGENT_STEP_WARN,
    ),
    criticSubagentStepCap: parseBudget(
      criticSubagentStepCap ?? env?.HUB_CRITIC_SUBAGENT_STEP_CAP,
      DEFAULT_CRITIC_SUBAGENT_STEP_CAP,
    ),
    exploreSubagentStepWarn: parseBudget(
      exploreSubagentStepWarn ?? env?.HUB_EXPLORE_SUBAGENT_STEP_WARN,
      fallbackRoleWarn ?? DEFAULT_EXPLORE_SUBAGENT_STEP_WARN,
    ),
    exploreSubagentStepCap: parseBudget(
      exploreSubagentStepCap ?? env?.HUB_EXPLORE_SUBAGENT_STEP_CAP,
      fallbackRoleCap ?? DEFAULT_EXPLORE_SUBAGENT_STEP_CAP,
    ),
    implementationSubagentStepWarn: parseBudget(
      implementationSubagentStepWarn ?? env?.HUB_IMPLEMENTATION_SUBAGENT_STEP_WARN,
      fallbackRoleWarn ?? DEFAULT_IMPLEMENTATION_SUBAGENT_STEP_WARN,
    ),
    implementationSubagentStepCap: parseBudget(
      implementationSubagentStepCap ?? env?.HUB_IMPLEMENTATION_SUBAGENT_STEP_CAP,
      fallbackRoleCap ?? DEFAULT_IMPLEMENTATION_SUBAGENT_STEP_CAP,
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
  maxBudgetRenewals,
  maxReadonlyLeaseRenewals,
  executionMode = '',
  advisory = '',
  ...budgetOverrides
} = {}) {
  const budgets = resolveRunawayBudgets({ env, ...budgetOverrides });
  const voice = advisory === 'voice';
  if (advisory) Object.assign(budgets, { toolCallCap: 0, progressLeaseWindow: 0,
    toolCallWarn: parseBudget(voice ? env.HUB_VOICE_TOOL_CALL_WARN : env.HUB_DIRECT_TOOL_CALL_WARN, voice ? 8 : 25) });
  const voiceUrgent = voice && budgets.toolCallWarn > 0 ? Math.max(14, budgets.toolCallWarn * 2) : 0;
  const budgetRenewalCap = parseBudget(maxBudgetRenewals ?? env?.HUB_MAX_BUDGET_RENEWALS, DEFAULT_MAX_BUDGET_RENEWALS);
  const readonlyLeaseRenewalCap = parseBudget(maxReadonlyLeaseRenewals ?? env?.HUB_MAX_READONLY_LEASE_RENEWALS, DEFAULT_MAX_READONLY_LEASE_RENEWALS);
  const isReadonlyMode = ['readonly', 'ask'].includes(String(executionMode || '').trim().toLowerCase());
  let rootToolCalls = 0;
  let criticRounds = 0;
  let maxSubagentSteps = 0;
  let maxCriticSubagentSteps = 0;
  let leaseRenewals = 0;
  let budgetRenewals = 0;
  let containedSubagents = 0;
  let maxZeroProgressWindows = 0;
  let nonConvergingStreaks = 0;
  let checkpointsEmitted = 0;
  let subagentCount = 0;
  let archivedSubagentSteps = 0;
  const archivedStepsByRole = { critic: 0, explore: 0, implementation: 0, general: 0 };
  const subagentCountByRoleMap = { critic: 0, explore: 0, implementation: 0, general: 0 };
  let criticRoundWarned = false;
  let breach = null;
  let latestAlert = null;
  const alerts = [];
  const newScope = (label, isSubagent = false, role = 'general') => ({
    label, isSubagent, role, steps: 0, sequence: 0, warned: false, progressInfoEmitted: false, started: false, ids: new Map(),
    waiting: [], window: [], patterns: new Map(), notice: undefined,
    leaseCalls: 0, leaseRenewals: 0, zeroProgressWindows: 0, leaseNudged: false, lastProgressSignature: '',
    seenReadonlyTargets: new Set(), newReadonlyTargetsInWindow: 0, readonlyLeaseRenewals: 0,
    convergence: { fingerprint: '', minFailureCount: Infinity, streak: 0, nudged: false },
    hasProgressSinceRenew: false, budgetRenewals: 0,
    wrapup: null, wrapupAttempts: 0, wrapupDeadline: 0, wrapupNotice: undefined, graceIds: new Map(),
    contained: false, voiceCodeSearchCalls: 0,
  });
  const root = newScope('', false, 'general');
  const subagents = new Map();
  const subKey = (id) => typeof id === 'string' && id.length <= 256 ? id : '';
  const subFields = (scope) => (scope.isSubagent
    ? { ...(scope.label ? { subagentLabel: scope.label } : {}), subagentRole: scope.role }
    : {});
  const archiveSubagentScope = (scope) => {
    if (!scope || !scope.isSubagent) return;
    archivedSubagentSteps += scope.steps;
    archivedStepsByRole[scope.role] = (archivedStepsByRole[scope.role] || 0) + scope.steps;
  };
  const getScope = (key, label, role = 'general') => {
    if (!key) return root;
    if (!subagents.has(key)) {
      if (subagents.size >= MAX_TRACKED_SUBAGENTS) {
        const oldestKey = subagents.keys().next().value;
        archiveSubagentScope(subagents.get(oldestKey));
        subagents.delete(oldestKey);
      }
      const created = newScope(label, true, role);
      subagents.set(key, created);
      subagentCount += 1;
      subagentCountByRoleMap[role] = (subagentCountByRoleMap[role] || 0) + 1;
    }
    return subagents.get(key);
  };
  const activeWrapup = (scope) => root.wrapup || scope.wrapup;
  const effectiveStepCap = (scope, baseCap) => {
    if (baseCap <= 0) return 0;
    const chunk = Math.max(2, Math.floor(baseCap * 0.5));
    return baseCap + scope.budgetRenewals * chunk;
  };

  const recordAlert = (alert) => {
    latestAlert = alert;
    if (alerts.length >= MAX_ALERTS) alerts.shift();
    alerts.push(alert);
  };

  const emitWarning = (scope, alert, instruction) => {
    const notice = instruction ? `${alert.label} ${instruction}` : '';
    if (alert.stage === 'wrapup') scope.wrapupNotice = notice;
    else if (notice) scope.notice = scope.notice ? `${scope.notice}\n\n${notice}`.slice(-1024) : notice;
    recordAlert(alert);
    onWarn?.(alert);
    if (notice) onNudge?.(alert);
    return alert;
  };

  const enterWrapup = (scope, details, description, abortCode, { loop = false, checkpointReason = '' } = {}) => {
    if (advisory) return null;
    const isCheckpoint = Boolean(checkpointReason);
    const checkpoint = {
      reason: checkpointReason || (loop ? 'doom_loop' : 'step_budget'),
      action: 'commit_incremental_and_report_blocker',
      requiredFields: ['completed_work', 'branch_or_files', 'concrete_blocker', 'next_step'],
      graceAttempts: WRAPUP_GRACE_ATTEMPTS,
      graceMs: WRAPUP_GRACE_MS,
    };
    if (isCheckpoint) checkpointsEmitted += 1;
    const instruction = isCheckpoint ? CHECKPOINT_WRAPUP_INSTRUCTION : WRAPUP_INSTRUCTION;
    const prefix = checkpointReason === 'progress_lease'
      ? '进展租约软刹车'
      : checkpointReason === 'non_converging_rework'
        ? '非收敛返工软刹车'
        : loop
          ? '重复工具循环'
          : '运行预算上限';
    scope.wrapup = { ...details, abortCode, description, loop, checkpointReason, instruction };
    scope.notice = undefined;
    scope.wrapupAttempts = 0;
    scope.wrapupDeadline = now() + WRAPUP_GRACE_MS;
    const subIsolationHint = scope.isSubagent ? '（仅限制该子代理，主会话不受影响）' : '';
    return emitWarning(scope, {
      ...details,
      stage: 'wrapup',
      severity: 'warning',
      checkpoint,
      label: isCheckpoint
        ? `${prefix}：${description}，已触发检查点收尾，请保留增量成果并回报具体阻塞点${subIsolationHint}。`
        : `${prefix}：${description}，已请求停止工具调用并输出检查点结论${subIsolationHint}。`,
    }, instruction);
  };

  const countWrapupAttempt = (scope, callId, key, { fromHook = false } = {}) => {
    if (breach) return breach;
    const target = root.wrapup ? root : scope;
    if (!target.wrapup) return null;
    const id = callId && JSON.stringify([key, callId]);
    if (id && target.graceIds.has(id)) return null;
    if (id) remember(target.graceIds, id, true, WRAPUP_GRACE_ATTEMPTS + 4);
    // Only renewed tool activity exhausts the grace period, not time spent writing the final answer.
    if (++target.wrapupAttempts <= WRAPUP_GRACE_ATTEMPTS && now() < target.wrapupDeadline) return null;
    // When PreToolUse hook is actively intercepting a subagent, contain only that subagent without aborting the main turn.
    if (fromHook && target.isSubagent) {
      if (!target.contained) {
        target.contained = true;
        containedSubagents += 1;
        const { abortCode, description, count, limit, subagentLabel, subagentRole } = target.wrapup;
        const containedAlert = {
          code: `${abortCode}_contained`,
          stage: 'contained',
          severity: 'warning',
          count,
          limit,
          ...(subagentLabel ? { subagentLabel } : {}),
          ...(subagentRole ? { subagentRole } : target.isSubagent ? { subagentRole: target.role } : {}),
          label: `子代理已隔离止损：${description}，已拦截其后续工具调用并等待检查点交接，主会话继续运行。`,
        };
        recordAlert(containedAlert);
        onWarn?.(containedAlert);
      }
      return null;
    }
    const { abortCode, description, loop, checkpointReason, count, limit, subagentLabel, subagentRole } = target.wrapup;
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
      ...(subagentRole ? { subagentRole } : target.isSubagent ? { subagentRole: target.role } : {}),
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
    scope.newReadonlyTargetsInWindow = 0;
    scope.hasProgressSinceRenew = true;
    scope.leaseRenewals += 1;
    leaseRenewals += 1;
  };

  const recordReadonlyExploration = (scope, toolName, argsHash, outcomeKind) => {
    if (outcomeKind !== 'success' || !toolName || !argsHash || scope.seenReadonlyTargets.size >= MAX_SEEN_READONLY_TARGETS) return;
    const key = `${toolName}:${argsHash}`;
    if (scope.seenReadonlyTargets.has(key)) return;
    scope.seenReadonlyTargets.add(key);
    scope.newReadonlyTargetsInWindow += 1;
  };

  const closeLeaseWindow = (scope) => {
    const { progressLeaseWindow, progressLeaseMaxZeroWindows } = budgets;
    if (activeWrapup(scope) || progressLeaseWindow <= 0 || progressLeaseMaxZeroWindows <= 0) return null;
    const minNewTargets = Math.max(1, Math.min(3, Math.ceil(progressLeaseWindow * 0.2)));
    if (scope.newReadonlyTargetsInWindow >= minNewTargets && scope.readonlyLeaseRenewals < readonlyLeaseRenewalCap) {
      scope.readonlyLeaseRenewals += 1;
      renewLease(scope);
      return null;
    }
    scope.newReadonlyTargetsInWindow = 0;
    scope.leaseCalls = 0;
    scope.zeroProgressWindows += 1;
    maxZeroProgressWindows = Math.max(maxZeroProgressWindows, scope.zeroProgressWindows);
    const sub = subFields(scope);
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
      if (progressKind === 'orchestration_query') {
        recordReadonlyExploration(scope, toolName, argsHash, outcomeKind);
        return null;
      }
      const sig = `${progressKind}:${toolName || ''}:${argsHash || ''}:${outcomeHash || ''}`;
      if (progressKind !== 'file_change' || sig !== scope.lastProgressSignature) {
        scope.lastProgressSignature = sig;
        renewLease(scope);
      }
      return null;
    }
    if (isReadonlyMode) recordReadonlyExploration(scope, toolName, argsHash, outcomeKind);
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
        const sub = subFields(scope);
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

  const budgetAlert = (scope, code, count, warnLimit, baseCap, what, capExceeded, warnExceeded, warnOnce = true, { allowRenewal = false } = {}) => {
    const sub = subFields(scope);
    const capLimit = allowRenewal ? effectiveStepCap(scope, baseCap) : baseCap;
    const isCapExceeded = allowRenewal ? (capLimit > 0 && count >= capLimit) : capExceeded;
    if (capLimit > 0 && isCapExceeded) {
      if (allowRenewal && scope.hasProgressSinceRenew && scope.budgetRenewals < budgetRenewalCap && !activeWrapup(scope)) {
        const prevCap = capLimit;
        scope.budgetRenewals += 1;
        scope.hasProgressSinceRenew = false;
        budgetRenewals += 1;
        const nextCap = effectiveStepCap(scope, baseCap);
        return emitWarning(scope, {
          code: `${code}_budget_renewed`,
          stage: 'renewed',
          severity: 'info',
          count,
          limit: nextCap,
          ...sub,
          label: `进展预算续期：${what}持续产出有效进展，已自动延长上限（${prevCap} → ${nextCap}，第 ${scope.budgetRenewals}/${budgetRenewalCap} 次）。`,
        }, '');
      }
      return enterWrapup(scope, { code: `${code}_cap_wrapup`, count, limit: capLimit, ...sub },
        `${what}达到安全上限（${count}/${capLimit}）`, `${code}_cap`);
    }
    if (warnOnce && warnLimit > 0 && warnExceeded) {
      const hasFreshProgress = allowRenewal
        && scope.hasProgressSinceRenew
        && scope.zeroProgressWindows === 0
        && scope.convergence.streak < 2;
      if (hasFreshProgress) {
        if (!scope.progressInfoEmitted) {
          scope.progressInfoEmitted = true;
          return emitWarning(scope, {
            code: `${code}_progress_info`,
            stage: 'progress_info',
            severity: 'info',
            count,
            limit: warnLimit,
            leaseRenewals: scope.leaseRenewals,
            ...sub,
            label: `运行进度提示：${what}已达 ${count}（进展正常，已续约 ${scope.leaseRenewals} 次），继续监控。`,
          }, '');
        }
        return null;
      }
      return emitWarning(scope, {
        code: `${code}_warn`, stage: 'nudge', severity: 'warning', count, limit: warnLimit, ...sub,
        label: `运行预算告警：${what}已达 ${count}（提醒阈值 ${warnLimit}），尚未判定为循环。`,
      }, 'Avoid unnecessary tool calls and summarize when you have enough evidence.');
    }
    return null;
  };

  const flushObservations = (scope) => {
    let alert = null;
    while (scope.waiting[0]?.finished && !activeWrapup(scope)) {
      const entry = scope.waiting.shift();
      const { toolName, argsHash, outcomeHash, outcomeKind, sequence } = entry;
      scope.window.push({ toolName, argsHash, outcomeKind, outcomeHash });
      if (scope.window.length > WINDOW_SIZE) scope.window.shift();
      if (advisory) {
        const key = `${toolName}:${argsHash}`;
        if (repeatedReadOrFailure(scope.window) && !scope.patterns.has(key)) {
          remember(scope.patterns, key, sequence, MAX_PATTERNS);
          alert = emitWarning(scope, { code: 'repeat_tool_nudge', stage: 'nudge', severity: 'info', label: '相同参数重复调用。' }, '请复用已有结果或定向切片；若失败请换策略。');
        }
        continue;
      }
      const loop = detectLoop(scope.window);
      if (loop) {
        const { code, count, limit, description, key } = loop;
        const details = { count, limit, ...subFields(scope) };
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
      if (!activeWrapup(scope)) {
        const convAlert = evaluateProgressAndConvergence(scope, entry);
        if (convAlert) alert = convAlert;
      }
      if (!activeWrapup(scope) && scope.waiting.length === 0 && budgets.progressLeaseWindow > 0 && budgets.progressLeaseMaxZeroWindows > 0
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
    if (activeWrapup(scope)) {
      countWrapupAttempt(scope, callId, key);
      return { counted: false, alert: null };
    }
    let startAlert = null;
    if (budgets.progressLeaseWindow > 0 && budgets.progressLeaseMaxZeroWindows > 0
      && scope.leaseCalls >= budgets.progressLeaseWindow) {
      startAlert = closeLeaseWindow(scope);
      if (activeWrapup(scope)) return { counted: false, alert: startAlert };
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
    const isVoiceCodeSearch = voice && VOICE_CODE_SEARCH_TOOLS.has(normalizeToolName(toolName));
    if (isVoiceCodeSearch) root.voiceCodeSearchCalls += 1;
    if (activeWrapup(root)) return startAlert;
    const { toolCallWarn, toolCallCap } = budgets;
    if (advisory) {
      if (rootToolCalls === toolCallWarn) return emitWarning(root, { code: 'tool_call_warn', stage: 'nudge', severity: 'info', count: rootToolCalls, limit: toolCallWarn, label: `已调用 ${rootToolCalls} 次工具。` },
        voice ? `证据足够请直接给口语结论。查状态优先一次 get_quick_summary。${VOICE_READONLY_ROUTING}`
          : '如证据足够请直接给结论；若需继续深挖请并行独立只读查询并只读必要片段。');
      if (rootToolCalls === voiceUrgent) return emitWarning(root, { code: 'voice_tool_call_urgent_nudge', stage: 'nudge', severity: 'warning', count: rootToolCalls, limit: voiceUrgent, label: `语音轮次已调用 ${rootToolCalls} 次工具。` },
        `请立即停止串行检索，尽快给出口语结论。${VOICE_READONLY_ROUTING}`);
      if (isVoiceCodeSearch && root.voiceCodeSearchCalls === VOICE_CODE_SEARCH_WARN) return emitWarning(root, { code: 'voice_code_search_nudge', stage: 'nudge', severity: 'info', count: root.voiceCodeSearchCalls, limit: VOICE_CODE_SEARCH_WARN, label: `语音轮次已检索代码 ${root.voiceCodeSearchCalls} 次。` },
        `查状态/断线/进度请用一次 get_quick_summary，勿串行翻代码。${VOICE_READONLY_ROUTING}`);
      return startAlert;
    }
    const alert = budgetAlert(root, 'tool_call', rootToolCalls, toolCallWarn, toolCallCap, '本轮工具调用次数',
      rootToolCalls >= toolCallCap, rootToolCalls >= toolCallWarn, !root.warned, { allowRenewal: true });
    if (alert && alert.stage === 'nudge') root.warned = true;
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
    if (breach || !subKey(callId)) return null;
    const scope = subId ? subagents.get(subKey(subId)) : root;
    if (!scope || activeWrapup(scope)) return null;
    const entry = scope.waiting.find((item) => item.callId === callId && !item.finished);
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
    if (breach) return null;
    const key = subKey(subId);
    const scope = key ? subagents.get(key) : root;
    if (!scope || activeWrapup(scope)) return null;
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

  const roleBudgets = (role) => (
    role === 'critic' ? { code: 'critic_subagent_step', warn: budgets.criticSubagentStepWarn, cap: budgets.criticSubagentStepCap }
      : role === 'explore' ? { code: 'subagent_step', warn: budgets.exploreSubagentStepWarn, cap: budgets.exploreSubagentStepCap }
        : role === 'implementation' ? { code: 'subagent_step', warn: budgets.implementationSubagentStepWarn, cap: budgets.implementationSubagentStepCap }
          : { code: 'subagent_step', warn: budgets.subagentStepWarn, cap: budgets.subagentStepCap }
  );

  const observeSubagentEvent = (event) => {
    if (breach || !event || typeof event !== 'object') return null;
    const { type, toolName } = event;
    const label = sanitizeSubagentLabel(event.label);
    const key = subKey(event.subId);
    if (type === 'tool_finish') return key ? observeToolFinish(event) : null;
    if (type === 'completed' || type === 'failed') {
      if (key && subagents.has(key)) {
        archiveSubagentScope(subagents.get(key));
        subagents.delete(key);
      }
      return null;
    }
    if (type !== 'started' && type !== 'step') return null;
    const classifiedRole = classifySubagentRole(label, event.agentType || '');
    const resolvedRole = typeof event.isCritic === 'boolean'
      ? (event.isCritic ? 'critic' : (classifiedRole === 'critic' ? 'general' : classifiedRole))
      : classifiedRole;
    const scopeKey = key || label;
    const existed = subagents.has(scopeKey);
    const scope = getScope(scopeKey, label, resolvedRole);
    if (existed && scope.isSubagent && scope.role !== resolvedRole) {
      if (typeof event.isCritic === 'boolean' || event.agentType || scope.role === 'general') {
        subagentCountByRoleMap[scope.role] = Math.max(0, (subagentCountByRoleMap[scope.role] || 0) - 1);
        scope.role = resolvedRole;
        subagentCountByRoleMap[scope.role] = (subagentCountByRoleMap[scope.role] || 0) + 1;
      }
    }
    const isCritic = scope.role === 'critic';
    if (type === 'started') {
      if (scope.started && key) return null;
      scope.started = true;
      if (root.wrapup) return null;
      if (!isCritic) return null;
      criticRounds += 1;
      const { criticRoundWarn, criticRoundCap } = budgets;
      const alert = budgetAlert(root, 'critic_round', criticRounds, criticRoundWarn, criticRoundCap,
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
    if (activeWrapup(scope)) return startAlert;
    const { code, warn, cap } = roleBudgets(scope.role);
    const alert = budgetAlert(scope, code, steps, warn, cap,
      `子代理 ${scope.label} 的工具步数`, steps >= cap, steps >= warn, !scope.warned, { allowRenewal: true });
    if (alert && alert.stage === 'nudge') scope.warned = true;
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
      const key = subKey(subId);
      const scope = key ? subagents.get(key) : root;
      if (root.wrapup) {
        if (!key || !scope?.wrapupNotice) {
          const notice = root.wrapupNotice;
          root.wrapupNotice = undefined;
          return notice;
        }
      }
      if (!scope) return;
      if (scope.wrapup) {
        const notice = scope.wrapupNotice;
        scope.wrapupNotice = undefined;
        return notice;
      }
      const notice = scope.notice;
      scope.notice = undefined;
      return notice;
    },
    denyToolForWrapup(toolName, callId, subId) {
      if (isTurnLifecycleToolName(toolName)) return;
      const key = subKey(subId);
      if (root.wrapup) {
        countWrapupAttempt(root, subKey(callId), key, { fromHook: true });
        return root.wrapup.instruction || WRAPUP_INSTRUCTION;
      }
      const scope = key ? subagents.get(key) : null;
      if (!scope?.wrapup) return;
      countWrapupAttempt(scope, subKey(callId), key, { fromHook: true });
      return scope.wrapup.instruction || WRAPUP_INSTRUCTION;
    },
    isBreached: () => Boolean(breach),
    getLatestAlert: () => latestAlert,
    getBreach: () => breach,
    snapshot: () => {
      let totalSubagentSteps = archivedSubagentSteps;
      const stepsByRoleAcc = { ...archivedStepsByRole };
      for (const scope of subagents.values()) {
        totalSubagentSteps += scope.steps;
        stepsByRoleAcc[scope.role] = (stepsByRoleAcc[scope.role] || 0) + scope.steps;
      }
      const subagentStepsByRole = {};
      const subagentCountByRole = {};
      for (const role of SUBAGENT_ROLES) {
        if (stepsByRoleAcc[role] > 0) subagentStepsByRole[role] = stepsByRoleAcc[role];
        if (subagentCountByRoleMap[role] > 0) subagentCountByRole[role] = subagentCountByRoleMap[role];
      }
      return {
        latestAlert,
        alerts: [...alerts],
        breach,
        stats: {
          rootToolCalls,
          maxSubagentSteps,
          maxCriticSubagentSteps,
          criticRounds,
          leaseRenewals,
          budgetRenewals,
          containedSubagents,
          maxZeroProgressWindows,
          nonConvergingStreaks,
          checkpointsEmitted,
          subagentCount,
          totalSubagentSteps,
          subagentStepsByRole,
          subagentCountByRole,
        },
      };
    },
  };
}
