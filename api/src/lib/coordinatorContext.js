'use strict';

const { contextPressure, isNativeContextBootstrap, runnerEpoch } = require('./superMaster');

const DEFAULT_COORDINATOR_HARD_CONTEXT_TOKENS = 180_000;
const DEFAULT_COORDINATOR_HARD_API_CALLS = 60;

function parseHardCap(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 0 ? num : fallback;
}

function coordinatorHardCaps(env = process.env) {
  return {
    contextTokens: parseHardCap(env?.HUB_COORDINATOR_HARD_CONTEXT_TOKENS, DEFAULT_COORDINATOR_HARD_CONTEXT_TOKENS),
    apiCalls: parseHardCap(env?.HUB_COORDINATOR_HARD_API_CALLS, DEFAULT_COORDINATOR_HARD_API_CALLS),
  };
}

function coordinatorContextSwitchReason(session, messages, host, { env = process.env } = {}) {
  if (session.nativeContextNeedsCheckpoint === true) return 'native_checkpoint_recovery';
  const caps = coordinatorHardCaps(env);
  const peakTokens = Number(session.contextPeakTokens) || 0;
  if (caps.contextTokens > 0 && peakTokens >= caps.contextTokens) return 'context_hard_cap';
  const phaseApiCalls = Math.max(0, (Number(session.sessionApiCalls) || 0) - (Number(session.lastCompactedApiCalls) || 0));
  if (caps.apiCalls > 0 && phaseApiCalls >= caps.apiCalls) return 'api_call_hard_cap';
  const awaitingFirstCloseout = isNativeContextBootstrap(session) && !Object.values(session.superMasterCompletedTurns || {})
    .some((turn) => turn.hostId === session.hostId && turn.runnerEpoch === runnerEpoch(session));
  // DSH has no native compaction event seam; its coordinator uses Hub pressure and handover.
  const nativeContext = host?.adapterType === 'copilot-cli' && host.controlPlane?.sdkAvailable === true
    && (Boolean(session.nativeContextSessionId) || awaitingFirstCloseout);
  return contextPressure(session, messages, { nativeContext }) ? 'legacy_pressure' : '';
}

function checkpointRecoveryNotice(reason, epoch) {
  const cause = reason === 'native_checkpoint_recovery' ? '底层原生上下文已失效，'
    : reason === 'context_hard_cap' ? '上下文已达到硬封顶阈值，'
    : reason === 'api_call_hard_cap' ? 'API 调用次数已达到硬封顶阈值，'
    : reason === 'legacy_pressure' ? '上下文已达到阶段切换阈值，' : '';
  return `${cause}已临时重建执行会话 · 第 ${epoch} 轮，历史消息与队列完整保留；可开启新阶段。`;
}

module.exports = {
  DEFAULT_COORDINATOR_HARD_CONTEXT_TOKENS,
  DEFAULT_COORDINATOR_HARD_API_CALLS,
  coordinatorHardCaps,
  coordinatorContextSwitchReason,
  checkpointRecoveryNotice,
};
