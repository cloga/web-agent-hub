'use strict';

const { contextPressure, isNativeContextBootstrap, runnerEpoch } = require('./superMaster');

function coordinatorContextSwitchReason(session, messages, host) {
  if (session.nativeContextNeedsCheckpoint === true) return 'native_checkpoint_recovery';
  const awaitingFirstCloseout = isNativeContextBootstrap(session) && !Object.values(session.superMasterCompletedTurns || {})
    .some((turn) => turn.hostId === session.hostId && turn.runnerEpoch === runnerEpoch(session));
  // DSH has no native compaction event seam; its coordinator uses Hub pressure and handover.
  const nativeContext = host?.adapterType === 'copilot-cli' && host.controlPlane?.sdkAvailable === true
    && (Boolean(session.nativeContextSessionId) || awaitingFirstCloseout);
  return contextPressure(session, messages, { nativeContext }) ? 'legacy_pressure' : '';
}

function checkpointRecoveryNotice(reason, epoch) {
  const cause = reason === 'native_checkpoint_recovery' ? '底层原生上下文已失效，'
    : reason === 'legacy_pressure' ? '上下文已达到阶段切换阈值，' : '';
  return `${cause}已临时重建执行会话 · 第 ${epoch} 轮，历史消息与队列完整保留；可开启新阶段。`;
}

module.exports = { coordinatorContextSwitchReason, checkpointRecoveryNotice };
