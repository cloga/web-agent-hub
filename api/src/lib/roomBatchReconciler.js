'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { redact } = require('./anomalyInbox');
const { isRetiredWorkOrder, reconcileClosedHumanBoundary } = require('./humanBoundaryGate');
const {
  DUE_SWEEP_PAGE_SIZE,
  DEFAULT_RESERVED_DUE_CAPACITY,
  DEFAULT_MAX_DUE_PER_TICK,
  DEFAULT_REGULAR_ACTIVE_BUDGET,
  INCONCLUSIVE_STATUSES,
  WORK_ORDER_SWEEP_STATES,
  canRecoverRunningAppend,
  classifyDueWorkOrder,
  classifyWorkOrderSweepState,
  collectDuePriorityCandidates,
  currentInconclusiveState,
  currentSlaRecovery,
  enterInconclusiveState,
  hasActiveSerialVerification,
  isHandoffReadInconclusive,
  isInconclusiveDue,
  listWorkOrdersPageIsolated,
  persistDueSweepState,
  reconcileInconclusiveWorkOrder,
  reconcileSlaOverdueWorkOrder,
  reserveHandoffReadRetry,
  workOrderGeneration,
} = require('./dueWorkOrderSweep');
const { beginHandoffPage, finishHandoffPage, isMissedHandoffDue, reconcileMissedHandoff } = require('./missedHandoffs');
const { reconcileMergeReceipt } = require('./workOrderMergeReconciliation');
const { hasPendingVerificationBaseRetry, isVerificationBaseRetryDue } = require('./workOrderSerialVerification');
const { isWaitingForVerifier, isStrandedVerifierRecovery, canRescheduleVerifier,
  isVerifierRecoveryOwner, VERIFIER_ROUTE_UNAVAILABLE } = require('./verificationRouteRetry');

const isDueVerificationRetry = ({ reasons }) => reasons.includes('verification_base_retry_due')
  || reasons.includes('verification_route_retry_due');
const { roomSweepSignal, withRoomSweepDeadline } = require('./roomSweepDeadline');
const { sweepWatchBatches } = require('./watchBatch');
const { needsPostMergeReconciliation, runPostMergeDeployCoordinator } = require('./postMergeDeployCoordinator');
const { batchScopeKeyOf, isUrgentFollowupTrigger } = require('./workOrderFollowupBatch');
const { evaluateAuthoritativeTrigger, isOrderStoppedOrSuperseded, shouldDeferFollowup } = require('./workOrderFollowup');
const { compareHostCapacity, isHostExecutionHealthy } = require('./hostCapacity');
const { reportedTurnState } = require('./turnLiveness');
const { loadMembers } = require('./auth');
const {
  EVENT_TYPES,
  buildEnvelope,
  hostGroup,
  resolveDefaultExecutionMode,
  sanitizeId,
  sessionGroup,
} = require('./protocol');
const { isWorkOrderTimeout } = require('./superMaster');
const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE, LEAD_TRIAGE_INCOMPLETE, isLeadTriageHandbackRetryDue,
  hasAutonomyExhaustionSignal } = require('./leadTriage');
const {
  VERIFIER_ROLE,
  notifyVerificationEscalation,
  reconcileVerificationRun,
} = require('./superMasterVerifier');
const {
  buildGroupChatContext,
  clampMaxHops,
  formatBatchAggregationReport,
  getParticipantReadCursor,
  resolveBatchTimeoutMs,
  resolveParticipantHostId,
  summarizeBatchState,
} = require('./groupChat');

const MAX_LEAD_SUMMARY_FAILOVERS = 2;
const WORK_ORDER_RECONCILE_MAX_FAILURES = 3;
const WORK_ORDER_RECONCILE_BACKOFF_BASE_MS = 30 * 1000;
const WORK_ORDER_RECONCILE_MAX_BACKOFF_MS = 15 * 60 * 1000;
const ROOM_SWEEP_INTERVAL_MS = 60 * 1000;
const ROOM_SWEEP_LEASE_MS = 2 * ROOM_SWEEP_INTERVAL_MS;
const ROOM_SWEEP_CHECKPOINT_MS = 1_000;
const ROOM_SWEEP_PAGE_SIZE = 16;
const ROOM_SWEEP_MAX_FOLLOWUPS = 16;
const ROOM_SWEEP_FOLLOWUP_READ_MS = 500;
const ROOM_SWEEP_FOLLOWUP_GROUP_MS = 900;
const ROOM_SWEEP_FOLLOWUP_BUDGET_MS = 2_000;
const ROOM_SWEEP_DISCOVERY_MS = 1_200;
const ROOM_SWEEP_MAX_SLOW_ROOMS = 32;
const workOrderReconcileFailureState = new WeakMap();
const roomSweepState = new WeakMap();

function getWorkOrderFailureMap(store) {
  let map = workOrderReconcileFailureState.get(store);
  if (!map) {
    map = new Map();
    workOrderReconcileFailureState.set(store, map);
  }
  return map;
}

function resolveLeadSummaryTimeoutMs(batchTimeoutMs = resolveBatchTimeoutMs()) {
  if (process.env.HUB_ROOM_BATCH_TIMEOUT_MS) {
    return batchTimeoutMs;
  }
  return Math.max(batchTimeoutMs * 2, 10 * 60 * 1000);
}

function getLeadSummaryDeadlineMs(chain, timeoutMs) {
  if (!chain || chain.phase !== 'lead_summary') return NaN;
  const summaryTimeoutMs = resolveLeadSummaryTimeoutMs(timeoutMs);
  const batch = chain.activeBatch;
  if (batch && batch.summaryDeadlineAt) {
    const explicit = Date.parse(batch.summaryDeadlineAt);
    if (Number.isFinite(explicit)) return explicit;
  }
  const baseTs = Date.parse(chain.updatedAt || (batch && batch.deadlineAt) || chain.startedAt || '');
  return Number.isFinite(baseTs) ? (baseTs + summaryTimeoutMs) : NaN;
}

function summaryDispatchPending(chain, turnId = chain?.activeBatch?.summaryTurnId) {
  return Boolean(turnId && chain?.phase === 'lead_summary' && !chain.stopped
    && chain.activeBatch?.summaryTurnId === turnId && chain.activeBatch.summaryDispatchedAt === '');
}

function roomSummaryTurnId(sessionId, chain, previousTurnId = '') {
  const { activeBatch, rootTurnId } = chain;
  const key = JSON.stringify([sessionId, rootTurnId, activeBatch.batchId || activeBatch.deadlineAt, previousTurnId]);
  return `t_room_summary_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

function createRoomBatchReconciler({
  getStore,
  sendToGroup,
  loadNodeAndHostMaps,
  isHostOnline,
  canMemberDispatchHost,
  buildParticipantInfos,
  buildGroupTimelinePayload,
  checkParticipantRepoDispatchReady,
  dispatchTurnStartReliably,
  reconcileWorkOrderLiveness,
  promoteQueuedBlockedWorkOrder,
  triggerSuperMasterWorkOrderVerification,
  returnVerifierRework,
  wakeTriage,
  reconcileFollowup,
  flushFollowupBatches,
  detectMissedFollowups,
  dueSweep = null,
  roomTimelineListLimit = 500,
}) {
  function pickRandomLeadHost(participants, hostMap, { excludeHostId = '', participantConfigs = {} } = {}) {
    const list = Array.isArray(participants) ? participants.filter(Boolean) : [];
    if (list.length === 0) return '';
    const filtered = excludeHostId ? list.filter((pid) => pid !== excludeHostId) : list;
    const basePool = (filtered.length > 0 ? filtered : list).filter((pid) => (
      isHostExecutionHealthy(hostMap?.get(resolveParticipantHostId(pid, participantConfigs)) || {})
    ));
    if (!basePool.length) return '';
    const onlinePool = hostMap
      ? basePool.filter((pid) => {
        const host = hostMap.get(resolveParticipantHostId(pid, participantConfigs));
        return isHostOnline(host) && isHostExecutionHealthy(host);
      })
      : [];
    const ranked = (onlinePool.length > 0 ? onlinePool : basePool).sort((a, b) => compareHostCapacity(
      hostMap?.get(resolveParticipantHostId(a, participantConfigs)) || {},
      hostMap?.get(resolveParticipantHostId(b, participantConfigs)) || {},
    ));
    const pool = ranked.filter((pid) => compareHostCapacity(
      hostMap?.get(resolveParticipantHostId(pid, participantConfigs)) || {},
      hostMap?.get(resolveParticipantHostId(ranked[0], participantConfigs)) || {},
    ) === 0);
    return pool[crypto.randomInt(0, pool.length)] || '';
  }

  function selectFallbackLeadHost({
    leadHostId,
    participantInfos,
    batchSnapshot,
    initiator,
    hostMap,
    nodeMap,
  }) {
    const candidates = (Array.isArray(participantInfos) ? participantInfos : [])
      .filter((p) => p && (p.participantId || p.hostId) && (p.participantId || p.hostId) !== leadHostId)
      .filter((p) => isHostOnline(hostMap.get(p.hostId)))
      .filter((p) => isHostExecutionHealthy(hostMap.get(p.hostId)))
      .filter((p) => canMemberDispatchHost(initiator, p.hostId, p, nodeMap).allowed);
    if (candidates.length === 0) return null;
    const tasks = (batchSnapshot && batchSnapshot.tasks && typeof batchSnapshot.tasks === 'object')
      ? Object.values(batchSnapshot.tasks)
      : [];
    const completedIds = new Set(tasks.filter((task) => task && task.status === 'completed')
      .map((task) => task.participantId || task.hostId));
    return candidates.sort((a, b) => compareHostCapacity(
      hostMap.get(a.hostId) || {}, hostMap.get(b.hostId) || {},
    ) || Number(completedIds.has(b.participantId || b.hostId))
      - Number(completedIds.has(a.participantId || a.hostId)))[0];
  }

  async function dispatchLeadSummaryTurn({
    store,
    session,
    summaryTurnId,
    leadHostId,
    batchSnapshot,
    chain,
    hostMap,
    nodeMap,
  }) {
    const sessionId = session.sessionId;
    const recoverable = summaryDispatchPending(chain, summaryTurnId);
    const pinnedHostId = recoverable ? batchSnapshot.summaryDispatchHostId : '';
    const checkDeadline = () => roomSweepSignal()?.throwIfAborted();
    checkDeadline();
    const participants = Array.isArray(session.participants) ? session.participants : [];
    const initiator = chain && chain.member ? chain.member : null;
    const participantInfos = buildParticipantInfos(participants, hostMap, nodeMap, session.participantConfigs, {
      projectRepo: session.projectRepo || null,
      toolkits: session.toolkits || [],
      member: initiator,
    });
    const primaryLeadInfo = participantInfos.find((p) => p.participantId === leadHostId)
      || { participantId: leadHostId, hostId: resolveParticipantHostId(leadHostId, session.participantConfigs) };
    const batchReport = formatBatchAggregationReport(batchSnapshot);
    const batchSummary = summarizeBatchState(batchSnapshot);

    const perm = pinnedHostId && pinnedHostId !== primaryLeadInfo.hostId
      ? { allowed: false, reason: '汇总群主的宿主机绑定已变更' }
      : canMemberDispatchHost(initiator, primaryLeadInfo.hostId, primaryLeadInfo, nodeMap);
    const online = isHostOnline(hostMap.get(primaryLeadInfo.hostId));
    const batchTasksList = (batchSnapshot && batchSnapshot.tasks && typeof batchSnapshot.tasks === 'object')
      ? Object.values(batchSnapshot.tasks)
      : [];
    const primaryLeadTask = batchTasksList.find(
      (t) => t && (t.participantId || t.hostId) === (primaryLeadInfo.participantId || leadHostId),
    );
    const primaryLeadFailed = Boolean(
      primaryLeadTask && (primaryLeadTask.status === 'failed' || primaryLeadTask.status === 'timed_out'),
    );

    let effectiveLeadInfo = primaryLeadInfo;
    let effectiveLeadHostId = primaryLeadInfo.participantId || leadHostId;
    let fallbackReason = '';

    if (!perm.allowed || (!pinnedHostId && (!online || primaryLeadFailed))) {
      fallbackReason = !perm.allowed
        ? perm.reason
        : (!online
          ? '主群主当前离线'
          : (primaryLeadTask.status === 'timed_out'
            ? '主群主首轮盲答超时'
            : `主群主首轮盲答失败（${primaryLeadTask.error || '执行出错'}）`));
      const fallbackLead = !pinnedHostId && selectFallbackLeadHost({
        leadHostId,
        participantInfos,
        batchSnapshot,
        initiator,
        hostMap,
        nodeMap,
      });
      if (fallbackLead) {
        effectiveLeadInfo = fallbackLead;
        effectiveLeadHostId = fallbackLead.participantId || fallbackLead.hostId;
        if (!recoverable) await store.mutateSession(sessionId, (latest) => {
          const c = latest.activeHopChain;
          if (!c || !c.activeTurns) return { abort: true };
          return {
            patch: {
              leadHostId: effectiveLeadHostId,
              autoSummarizeAll: true,
              activeHopChain: {
                ...c,
                leadHostId: effectiveLeadHostId,
                activeTurns: { ...c.activeTurns, [summaryTurnId]: effectiveLeadHostId },
                updatedAt: new Date().toISOString(),
              },
            },
          };
        }).catch(() => {});
      } else {
        const reason = !perm.allowed
          ? perm.reason
          : (!online ? '主群主与全部顺位成员当前均离线' : fallbackReason);
        const fallbackText = `ℹ️ 本批已完成，主群主「${primaryLeadInfo.displayName || leadHostId}」及群内其他成员当前均不可用（${reason}），暂跳过自动总结。待节点上线后可直接 @ 任意成员继续汇总。`;
        await store.appendMessage(sessionId, {
          turnId: summaryTurnId,
          role: 'system',
          content: fallbackText,
          senderType: 'system',
          senderName: '系统汇总',
          replyToTurnId: (chain && chain.rootTurnId) || '',
        });
        await store.mutateSession(sessionId, (latest) => {
          const c = latest.activeHopChain;
          if (!c || (recoverable && !summaryDispatchPending(c, summaryTurnId))) return { abort: true };
          const nextTurns = { ...(c.activeTurns || {}) };
          delete nextTurns[summaryTurnId];
          return {
            patch: {
              activeHopChain: {
                ...c,
                phase: 'done',
                activeTurns: nextTurns,
                updatedAt: new Date().toISOString(),
              },
            },
          };
        }).catch(() => {});
        await sendToGroup({
          group: sessionGroup(sessionId),
          message: buildEnvelope(
            EVENT_TYPES.ROOM_BATCH,
            { batch: batchSummary, phase: 'done', leadSummarySkipped: reason },
            { sessionId, turnId: summaryTurnId, hostId: leadHostId },
          ),
        }).catch(() => {});
        return { dispatched: false, reason };
      }
    }

    const isFallbackLead = effectiveLeadHostId !== leadHostId;
    const summaryBackingHostId = effectiveLeadInfo.hostId || effectiveLeadHostId;
    if (recoverable && !pinnedHostId) {
      // Pin the destination before enqueue, so retries cannot put the same turn in another host partition.
      checkDeadline();
      const { result: pinned } = await store.mutateSession(sessionId, (latest) => {
        const c = latest.activeHopChain;
        if (latest.archivedAt || !summaryDispatchPending(c, summaryTurnId) || c.activeBatch.summaryDispatchHostId) {
          return { abort: true };
        }
        return {
          patch: {
            ...(isFallbackLead ? { leadHostId: effectiveLeadHostId, autoSummarizeAll: true } : {}),
            activeHopChain: {
              ...c,
              leadHostId: effectiveLeadHostId,
              activeTurns: { ...c.activeTurns, [summaryTurnId]: effectiveLeadHostId },
              activeBatch: { ...c.activeBatch, summaryDispatchHostId: summaryBackingHostId },
            },
          },
          result: true,
        };
      });
      if (!pinned) return { dispatched: false, reason: 'summary_intent_changed' };
    }

    checkDeadline();
    const recentMessages = await store.listMessages(sessionId, roomTimelineListLimit);
    const remainingSummaryRounds = Math.max(
      0,
      clampMaxHops(session.maxHops) - Number((chain && chain.roundsUsed) || 0),
    );
    const continuationHint = remainingSummaryRounds > 0
      ? `若需继续下一轮深度分工或红队互评，可直接在回复末尾 @ 对应成员继续编排（剩余 ${remainingSummaryRounds} 轮）；若已充分收敛，直接输出最终结论即可。`
      : '本轮编排预算已达上限，请直接输出最终结论，不要再 @ 其他成员。';
    const summaryInstruction = isFallbackLead
      ? `主群主「${primaryLeadInfo.displayName || leadHostId}」当前不可用（${fallbackReason}），由你作为本批顺位代理群主，整合上述本批所有成员的回执（包括失败、超时或未派发节点）。${continuationHint}`
      : `请整合上述本批所有成员的回执（包括失败、超时或未派发节点）。${continuationHint}`;
    const summaryCtx = buildGroupChatContext({
      roomTitle: session.title || 'Group Chat',
      targetHost: effectiveLeadInfo,
      participantInfos,
      recentMessages,
      currentPrompt: summaryInstruction,
      participantCursor: getParticipantReadCursor(session, effectiveLeadHostId),
      speakerName: '系统汇总',
      hopDepth: Number((chain && chain.roundsUsed) || 0),
      maxHops: session.maxHops,
      maxParallelWorkers: session.maxParallelWorkers,
      leadHostId: effectiveLeadHostId,
      phase: 'lead_summary',
      batchReport,
      batchSnapshot,
      projectRepo: session.projectRepo || null,
      toolkits: session.toolkits || [],
    });
    const summaryPrompt = summaryCtx.prompt;

    await sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(
        EVENT_TYPES.ROOM_BATCH,
        {
          batch: batchSummary,
          phase: 'lead_summary',
          summaryTurnId,
          leadHostId: effectiveLeadHostId,
          ...(isFallbackLead ? { fallbackFromLeadHostId: leadHostId, fallbackReason } : {}),
        },
        { sessionId, turnId: summaryTurnId, hostId: effectiveLeadHostId },
      ),
    }).catch(() => {});

    await sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(
        EVENT_TYPES.ROOM_HANDOFF,
        {
          fromHostId: 'system',
          fromDisplayName: isFallbackLead ? `代理汇总（${primaryLeadFailed && online ? '原群主首轮失败' : '原群主离线'}）` : '批次汇总',
          toParticipantId: effectiveLeadHostId,
          toHostId: effectiveLeadInfo.hostId || effectiveLeadHostId,
          toDisplayName: effectiveLeadInfo.displayName || effectiveLeadHostId,
          toHostDisplayName: effectiveLeadInfo.hostDisplayName || '',
          sameHostShared: Boolean(effectiveLeadInfo.sameHostShared),
          toAdapterType: effectiveLeadInfo.adapterType || 'dsh',
          hopDepth: Number((chain && chain.roundsUsed) || 0),
          maxHops: Number((chain && chain.maxRounds) || session.maxHops || 3),
          nextTurnId: summaryTurnId,
          replyToTurnId: (chain && chain.rootTurnId) || '',
          phase: 'lead_summary',
        },
        { sessionId, turnId: summaryTurnId, hostId: effectiveLeadInfo.hostId || effectiveLeadHostId },
      ),
    }).catch(() => {});

    const summaryEnvelope = buildEnvelope(
      EVENT_TYPES.TURN_START,
      {
        prompt: summaryPrompt,
        attachments: [],
        isRoom: true,
        isRoomLead: true,
        sourceMessageId: (chain && chain.sourceMessageId) || '',
        participantId: effectiveLeadHostId,
        participantName: effectiveLeadInfo.displayName || effectiveLeadHostId,
        groupTimeline: buildGroupTimelinePayload(summaryCtx, effectiveLeadHostId),
        ...(effectiveLeadInfo.model ? { model: effectiveLeadInfo.model } : {}),
        ...(effectiveLeadInfo.workspacePath ? { workspacePath: effectiveLeadInfo.workspacePath, requireWorkspacePath: true } : {}),
        ...(effectiveLeadInfo.sessionEpoch > 0 ? { sessionEpoch: effectiveLeadInfo.sessionEpoch } : {}),
        executionMode: (chain && chain.executionMode) || resolveDefaultExecutionMode(),
        deliveryMode: 'normal',
        autoApprove: ((chain && chain.executionMode) || resolveDefaultExecutionMode()) === 'autopilot',
        reportFailureToHub: true,
        member: initiator,
      },
      {
        sessionId,
        turnId: summaryTurnId,
        hostId: summaryBackingHostId,
        sessionGroup: sessionGroup(sessionId),
      },
    );
    if (recoverable) {
      const currentIntent = (latest) => {
        const c = latest?.activeHopChain;
        return !latest?.archivedAt && summaryDispatchPending(c, summaryTurnId)
          && c.activeBatch.summaryDispatchHostId === summaryBackingHostId
          && resolveParticipantHostId(effectiveLeadHostId, latest.participantConfigs) === summaryBackingHostId;
      };
      const markDispatched = async () => {
        checkDeadline();
        const { result } = await store.mutateSession(sessionId, (latest) => {
          if (!currentIntent(latest)) return { abort: true };
          const c = latest.activeHopChain;
          const now = Date.now();
          return { patch: { activeHopChain: { ...c, activeBatch: {
            ...c.activeBatch,
            summaryDispatchedAt: new Date(now).toISOString(),
            summaryDeadlineAt: new Date(now + resolveLeadSummaryTimeoutMs()).toISOString(),
          } } }, result: true };
        });
        return Boolean(result);
      };
      checkDeadline();
      const dispatch = await dispatchTurnStartReliably(store, summaryBackingHostId, summaryEnvelope, {
        requireDurability: true,
        dispatchLeaseSeq: 1,
        dispatchLeaseToken: summaryTurnId,
        reportAcknowledged: true,
        authorizeDispatch: async () => {
          checkDeadline();
          return currentIntent(await store.getSession(sessionId));
        },
        beforeSend: markDispatched,
      });
      // A fenced ACK tombstone is also proof of delivery. Otherwise the polling queue survives a lost push.
      if (dispatch?.reason === 'already_acknowledged') await markDispatched();
      if (dispatch?.reason === 'dispatch_not_reserved') {
        console.warn('[room.reconciler] Summary queue reservation deferred.', redact(sessionId, 100), redact(summaryTurnId, 100));
      }
      return { dispatched: Boolean(dispatch?.sent), summaryTurnId, effectiveLeadHostId, isFallbackLead };
    }
    const dispatch = await dispatchTurnStartReliably(store, summaryBackingHostId, summaryEnvelope);
    if (dispatch && !dispatch.sent && dispatch.reason !== 'pubsub_not_configured') {
      await store.appendMessage(sessionId, {
        turnId: summaryTurnId,
        role: 'system',
        content: `⚠️ 向群主「${effectiveLeadInfo.displayName || effectiveLeadHostId}」派发汇总失败，本轮已自动结束，可手动 @ 任意成员继续总结。`,
        senderType: 'system',
        senderName: '系统汇总',
        replyToTurnId: (chain && chain.rootTurnId) || '',
      }).catch(() => {});
      await store.mutateSession(sessionId, (latest) => {
        const c = latest.activeHopChain;
        if (!c) return { abort: true };
        const nextTurns = { ...(c.activeTurns || {}) };
        delete nextTurns[summaryTurnId];
        return {
          patch: {
            activeHopChain: {
              ...c,
              phase: 'done',
              activeTurns: nextTurns,
              updatedAt: new Date().toISOString(),
            },
          },
        };
      }).catch(() => {});
      await sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: batchSummary, phase: 'done', leadSummaryFailed: '实时通道派发失败' },
          { sessionId, turnId: summaryTurnId, hostId: effectiveLeadHostId },
        ),
      }).catch(() => {});
    }
    return {
      dispatched: Boolean(dispatch && dispatch.sent),
      summaryTurnId,
      effectiveLeadHostId,
      isFallbackLead,
    };
  }

  async function reconcileRoomBatchTimeout(store, session, {
    hostMap = null, nodeMap = null, nowMs = Date.now(), noteSummaryDispatch,
  } = {}) {
    if (!session || session.kind !== 'room') return null;
    const chain = session.activeHopChain;
    if (!chain || chain.stopped || !chain.activeBatch) return null;
    const batch = chain.activeBatch;
    const timeoutMs = resolveBatchTimeoutMs();
    const summaryTimeoutMs = resolveLeadSummaryTimeoutMs(timeoutMs);
    const getMaps = async () => {
      if (!hostMap || !nodeMap) ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
      return { hostMap, nodeMap };
    };
    const turnStillRunning = (hosts, hostId, turnId) => {
      const host = hosts.get(hostId);
      const state = reportedTurnState(host, turnId, nowMs);
      return state === 'active' || (state === 'unknown' && host?.draining && isHostOnline(host, nowMs));
    };
    const dispatchPendingSummary = async (target) => {
      roomSweepSignal()?.throwIfAborted();
      const c = target.activeHopChain;
      noteSummaryDispatch?.(c.activeBatch.summaryTurnId);
      await dispatchLeadSummaryTurn({
        store, session: target, summaryTurnId: c.activeBatch.summaryTurnId,
        leadHostId: c.activeTurns?.[c.activeBatch.summaryTurnId] || c.leadHostId || target.leadHostId,
        batchSnapshot: c.activeBatch, chain: c, ...await getMaps(),
      });
    };

    // Branch A: Lead summary itself timed out -> first try autonomous failover to another online Agent
    // as the new Lead so agents remain in charge of orchestration/convergence; only fall back to `done`
    // when no other online candidate is available or failover cap is reached.
    if (batch.summaryTriggered) {
      if (chain.phase !== 'lead_summary') return null;
      if (summaryDispatchPending(chain)) {
        await dispatchPendingSummary(session);
        return session;
      }
      const summaryDeadlineMs = getLeadSummaryDeadlineMs(chain, timeoutMs);
      if (!Number.isFinite(summaryDeadlineMs) || nowMs < summaryDeadlineMs) return null;

      const maps = await getMaps();
      const summaryTurnId = batch.summaryTurnId || Object.keys(chain.summaryTurnIds || {})[0] || '';
      const summaryHostId = resolveParticipantHostId(
        chain.activeTurns?.[summaryTurnId] || chain.leadHostId || session.leadHostId, session.participantConfigs,
      );
      if (turnStillRunning(maps.hostMap, summaryHostId, summaryTurnId)) return null;
      const participants = Array.isArray(session.participants) ? session.participants : [];
      const initiator = chain && chain.member ? chain.member : null;
      const participantInfos = buildParticipantInfos(participants, maps.hostMap, maps.nodeMap, session.participantConfigs, {
        projectRepo: session.projectRepo || null,
        toolkits: session.toolkits || [],
        member: initiator,
      });
      const prevTimedOutLeads = Array.isArray(batch.timedOutLeads) ? batch.timedOutLeads.filter(Boolean) : [];
      const currentLeadId = sanitizeId(
        (batch.summaryTurnId && chain.activeTurns && chain.activeTurns[batch.summaryTurnId])
        || chain.leadHostId
        || session.leadHostId,
      );
      const excludedLeads = new Set([...prevTimedOutLeads, ...(currentLeadId ? [currentLeadId] : [])]);
      const canAttemptFailover = prevTimedOutLeads.length < MAX_LEAD_SUMMARY_FAILOVERS;
      const failoverCandidates = canAttemptFailover
        ? participantInfos.filter((p) => (
            p
            && (p.participantId || p.hostId)
            && !excludedLeads.has(p.participantId || p.hostId)
            && checkParticipantRepoDispatchReady(p, session.projectRepo || null).ready
          ))
        : [];
      const nextLeadInfo = failoverCandidates.length > 0
        ? selectFallbackLeadHost({
            leadHostId: currentLeadId,
            participantInfos: failoverCandidates,
            batchSnapshot: batch,
            initiator,
            hostMap: maps.hostMap,
            nodeMap: maps.nodeMap,
          })
        : null;

      const nextSummaryTurnId = nextLeadInfo
        ? roomSummaryTurnId(session.sessionId, chain, batch.summaryTurnId || '')
        : '';

      const { session: updated, result } = await store.mutateSession(session.sessionId, (latest) => {
        const c = latest.activeHopChain;
        if (!c || c.stopped || c.phase !== 'lead_summary' || summaryDispatchPending(c)
          || c.activeBatch?.summaryTurnId !== batch.summaryTurnId) return { abort: true };
        const sDeadlineMs = getLeadSummaryDeadlineMs(c, timeoutMs);
        if (!Number.isFinite(sDeadlineMs) || nowMs < sDeadlineMs) return { abort: true };
        const b = c.activeBatch || {};
        const sTurnId = b.summaryTurnId || Object.keys(c.summaryTurnIds || {})[0] || '';
        const nextActiveTurns = { ...(c.activeTurns || {}) };
        const leadId = (sTurnId && nextActiveTurns[sTurnId]) || sanitizeId(c.leadHostId || latest.leadHostId);
        if (sTurnId) delete nextActiveTurns[sTurnId];
        for (const tid of Object.keys(c.summaryTurnIds || {})) {
          delete nextActiveTurns[tid];
        }
        const nextTimedOutLeads = Array.from(new Set([...(Array.isArray(b.timedOutLeads) ? b.timedOutLeads : []), ...(leadId ? [leadId] : [])]));

        if (nextLeadInfo && nextSummaryTurnId) {
          const nextLeadPid = nextLeadInfo.participantId || nextLeadInfo.hostId;
          nextActiveTurns[nextSummaryTurnId] = nextLeadPid;
          const nextBatch = {
            ...b,
            summaryTriggered: true,
            summaryTurnId: nextSummaryTurnId,
            summaryDispatchedAt: '',
            summaryDispatchHostId: '',
            summaryDeadlineAt: new Date(nowMs + summaryTimeoutMs).toISOString(),
            timedOutLeads: nextTimedOutLeads,
          };
          const nextChain = {
            ...c,
            updatedAt: new Date(nowMs).toISOString(),
            phase: 'lead_summary',
            leadHostId: nextLeadPid,
            activeTurns: nextActiveTurns,
            activeBatch: nextBatch,
            summaryTurnIds: { ...(c.summaryTurnIds || {}), [nextSummaryTurnId]: true },
          };
          const nextTurnRoots = { ...(latest.turnRoots || {}), [nextSummaryTurnId]: c.rootTurnId || '' };
          return {
            patch: {
              leadHostId: nextLeadPid,
              autoSummarizeAll: true,
              activeHopChain: nextChain,
              turnRoots: nextTurnRoots,
            },
            result: {
              action: 'failover',
              summaryTurnId: sTurnId,
              leadHostId: leadId,
              nextLeadHostId: nextLeadPid,
              nextSummaryTurnId,
              rootTurnId: c.rootTurnId || '',
            },
          };
        }

        const nextBatch = { ...b, summaryTimedOut: true, timedOutLeads: nextTimedOutLeads };
        const nextChain = {
          ...c,
          updatedAt: new Date(nowMs).toISOString(),
          phase: 'done',
          activeTurns: nextActiveTurns,
          activeBatch: nextBatch,
        };
        return {
          patch: { activeHopChain: nextChain },
          result: {
            action: 'done',
            summaryTurnId: sTurnId,
            leadHostId: leadId,
            batchSnapshot: nextBatch,
            rootTurnId: c.rootTurnId || '',
          },
        };
      });

      if (!result) return null;
      if (result.leadHostId && result.summaryTurnId) {
        const cancelBackingHostId = resolveParticipantHostId(result.leadHostId, session.participantConfigs);
        await sendToGroup({
          group: hostGroup(cancelBackingHostId),
          message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, { reason: 'summary_timeout' }, {
            sessionId: session.sessionId,
            turnId: result.summaryTurnId,
            hostId: cancelBackingHostId,
          }),
        }).catch(() => {});
      }
      const oldLeadInfo = participantInfos.find((p) => p.participantId === result.leadHostId);
      const leadDisplay = (oldLeadInfo && oldLeadInfo.displayName)
        || (maps.nodeMap.get(result.leadHostId) && maps.nodeMap.get(result.leadHostId).displayName)
        || (maps.hostMap.get(result.leadHostId) && maps.hostMap.get(result.leadHostId).displayName)
        || result.leadHostId
        || '群主';

      if (result.action === 'failover' && result.nextLeadHostId && result.nextSummaryTurnId && updated) {
        const newLeadInfo = participantInfos.find((p) => p.participantId === result.nextLeadHostId);
        const nextLeadDisplay = (newLeadInfo && newLeadInfo.displayName)
          || (maps.nodeMap.get(result.nextLeadHostId) && maps.nodeMap.get(result.nextLeadHostId).displayName)
          || (maps.hostMap.get(result.nextLeadHostId) && maps.hostMap.get(result.nextLeadHostId).displayName)
          || result.nextLeadHostId;
        await store.appendMessage(session.sessionId, {
          role: 'system',
          content: `🔄 原群主「${leadDisplay}」汇总超时未返回，已自动随机切换新群主「${nextLeadDisplay}」继续自主汇总与编排。`,
          senderType: 'system',
          senderName: '系统兜底',
          replyToTurnId: result.rootTurnId || '',
        }).catch(() => {});
        await dispatchPendingSummary(updated);
        return updated;
      }

      await store.appendMessage(session.sessionId, {
        turnId: result.summaryTurnId || undefined,
        role: 'system',
        content: `⚠️ 群主「${leadDisplay}」汇总超时且无其他在线成员可接任，本轮兜底结束。可直接 @ 任意成员继续。`,
        senderType: 'system',
        senderName: '系统兜底',
        replyToTurnId: result.rootTurnId || '',
      }).catch(() => {});
      await sendToGroup({
        group: sessionGroup(session.sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: summarizeBatchState(result.batchSnapshot), phase: 'done', leadSummaryTimedOut: true },
          { sessionId: session.sessionId, turnId: result.summaryTurnId || '', hostId: result.leadHostId || '' },
        ),
      }).catch(() => {});
      return updated;
    }

    // Branch B: Parallel worker / @all batch timed out before summary was triggered
    const deadlineMs = batch.deadlineAt ? Date.parse(batch.deadlineAt) : NaN;
    if (!Number.isFinite(deadlineMs) || nowMs < deadlineMs) return null;
    const maps = await getMaps();

    const { session: updated, result } = await store.mutateSession(session.sessionId, (latest) => {
      const c = latest.activeHopChain;
      if (!c || c.stopped || !c.activeBatch || c.activeBatch.summaryTriggered
        || c.activeBatch.batchId !== batch.batchId) {
        return { abort: true };
      }
      const b = c.activeBatch;
      const dMs = b.deadlineAt ? Date.parse(b.deadlineAt) : NaN;
      if (!Number.isFinite(dMs) || nowMs < dMs) {
        return { abort: true };
      }
      const nextTasks = { ...(b.tasks || {}) };
      const nextActiveTurns = { ...(c.activeTurns || {}) };
      const timedOutTurns = [];
      for (const [tid, task] of Object.entries(nextTasks)) {
        if (task?.status === 'pending' && !turnStillRunning(maps.hostMap, task.hostId, tid)) {
          nextTasks[tid] = {
            ...task,
            status: 'timed_out',
            error: '任务超时未返回',
            completedAt: new Date(nowMs).toISOString(),
          };
          delete nextActiveTurns[tid];
          timedOutTurns.push({ turnId: tid, hostId: task.hostId });
        }
      }
      const stillPending = Object.values(nextTasks).some((task) => task?.status === 'pending');
      if (stillPending) {
        if (!timedOutTurns.length) return { abort: true };
        const batchSnapshot = { ...b, tasks: nextTasks };
        return {
          patch: { activeHopChain: { ...c, activeTurns: nextActiveTurns, activeBatch: batchSnapshot } },
          result: { timedOutTurns, batchSnapshot, stillPending },
        };
      }

      const leadId = sanitizeId(c.leadHostId || latest.leadHostId);
      const shouldSummarize = Boolean(leadId && (b.kind === 'worker_batch' || (b.kind === 'all_discussion' && c.autoSummarizeAll)));
      const summaryTurnId = shouldSummarize ? roomSummaryTurnId(session.sessionId, c) : '';
      const nextBatch = {
        ...b,
        tasks: nextTasks,
        summaryTriggered: true,
        ...(summaryTurnId ? {
          summaryTurnId, summaryDispatchedAt: '', summaryDispatchHostId: '',
          summaryDeadlineAt: new Date(nowMs + summaryTimeoutMs).toISOString(),
        } : {}),
      };
      const nextSummaryTurnIds = { ...(c.summaryTurnIds || {}) };
      if (summaryTurnId) {
        nextActiveTurns[summaryTurnId] = leadId;
        nextSummaryTurnIds[summaryTurnId] = true;
      }
      const nextTurnRoots = { ...(latest.turnRoots || {}) };
      if (summaryTurnId && c.rootTurnId) {
        nextTurnRoots[summaryTurnId] = c.rootTurnId;
      }
      const nextChain = {
        ...c,
        updatedAt: new Date(nowMs).toISOString(),
        phase: shouldSummarize ? 'lead_summary' : 'done',
        turnsUsed: Number(c.turnsUsed || 0) + (summaryTurnId ? 1 : 0),
        activeTurns: nextActiveTurns,
        activeBatch: nextBatch,
        summaryTurnIds: nextSummaryTurnIds,
      };
      return {
        patch: { activeHopChain: nextChain, turnRoots: nextTurnRoots },
        result: {
          timedOutTurns,
          batchSnapshot: nextBatch,
          triggerSummary: shouldSummarize,
        },
      };
    });

    if (!result) return null;

    // Best-effort cancel timed-out turns on hosts
    for (const item of result.timedOutTurns || []) {
      if (!item.hostId || !item.turnId) continue;
      await sendToGroup({
        group: hostGroup(item.hostId),
        message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, { reason: 'batch_timeout' }, {
          sessionId: session.sessionId,
          turnId: item.turnId,
          hostId: item.hostId,
        }),
      }).catch(() => {});
    }

    if (result.triggerSummary && updated) {
      await dispatchPendingSummary(updated);
    } else if (result.batchSnapshot) {
      await sendToGroup({
        group: sessionGroup(session.sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: summarizeBatchState(result.batchSnapshot), phase: result.stillPending ? 'progress' : 'done' },
          { sessionId: session.sessionId },
        ),
      }).catch(() => {});
    }
    return updated;
  }

  async function reconcileAllExpiredRoomBatches(store = getStore(), nowMs = Date.now(), {
    deadlineAtMs = Infinity, cursor = null, dueSweep: dueSweepOverride = null,
  } = {}) {
    return withRoomSweepDeadline(deadlineAtMs, (abortSignal) => reconcileRooms(
      store, nowMs, cursor, deadlineAtMs, abortSignal, dueSweepOverride,
    ));
  }

  async function reconcileRooms(store, nowMs, cursor, deadlineAtMs, abortSignal, dueSweepOverride = null) {
    const dueCfg = { ...(dueSweep || {}), ...(dueSweepOverride || {}) };
    const reservedDueCapacity = Math.max(1, Number(dueCfg.reservedDueCapacity ?? DEFAULT_RESERVED_DUE_CAPACITY));
    const maxDuePerTick = Math.max(reservedDueCapacity, Number(dueCfg.maxDuePerTick ?? DEFAULT_MAX_DUE_PER_TICK));
    const regularActiveBudget = Math.max(1, Number(dueCfg.regularActiveBudget ?? DEFAULT_REGULAR_ACTIVE_BUDGET));
    const discoveryPageSize = Math.max(1, Number(dueCfg.discoveryPageSize ?? DUE_SWEEP_PAGE_SIZE));
    const checkpoint = { roomId: '', stage: 'rooms', afterOrderId: '', followups: [], ...cursor };
    // Older cursors used room-wide backoff for follow-ups; don't carry it into order scans.
    const slowRooms = new Map((checkpoint.slowRooms || []).filter((entry) => entry.stage !== 'followups')
      .map((entry) => [entry.roomId, entry]));
    const followupBackoffs = new Map(checkpoint.followupBackoffs || []);
    const stopped = () => abortSignal?.aborted || Date.now() >= deadlineAtMs;
    const checkDeadline = () => {
      abortSignal?.throwIfAborted();
      if (stopped()) throw new DOMException('Room sweep deadline reached', 'TimeoutError');
    };
    const sliceDeadline = (maxMs) => {
      const start = Date.now();
      return start + Math.min(maxMs, Math.floor((deadlineAtMs - start) / 2));
    };
    const loadMaps = async () => {
      if (!hostMap) ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
      checkDeadline();
    };
    const timeoutMs = resolveBatchTimeoutMs();
    const batchExpired = (s) => {
      if (!s || s.kind !== 'room') return false;
      const c = s.activeHopChain;
      if (!c || c.stopped || !c.activeBatch) return false;
      if (c.activeBatch.summaryTriggered) {
        if (c.phase !== 'lead_summary') return false;
        if (summaryDispatchPending(c)) return true;
        const sDeadlineMs = getLeadSummaryDeadlineMs(c, timeoutMs);
        return Number.isFinite(sDeadlineMs) && nowMs >= sDeadlineMs;
      }
      const dMs = c.activeBatch.deadlineAt ? Date.parse(c.activeBatch.deadlineAt) : NaN;
      return Number.isFinite(dMs) && nowMs >= dMs;
    };
    let hostMap = null;
    let nodeMap = null;
    let swept = 0;
    let triggered = 0;
    let workOrdersReconciled = 0;
    let workOrdersSkipped = 0;
    let dueDiscovered = 0;
    let dueProcessed = 0;
    let inconclusiveUpdated = 0;
    let slaRecoveriesCreated = 0;
    let compensationsExecuted = 0;
    const stateCounts = {
      [WORK_ORDER_SWEEP_STATES.RUNNING]: 0,
      [WORK_ORDER_SWEEP_STATES.QUEUED]: 0,
      [WORK_ORDER_SWEEP_STATES.RETRYING]: 0,
      [WORK_ORDER_SWEEP_STATES.BLOCKED]: 0,
    };
    const workOrderErrors = [];
    const recordIsolatedError = (err) => {
      const record = { roomId: err.roomId, workOrderId: err.workOrderId || '',
        error: err.error || 'work order read failed', failures: 1, exhausted: false };
      workOrderErrors.push(record);
      console.warn('[room.reconciler] Isolated work order error in sweep.', record);
    };
    const failureMap = getWorkOrderFailureMap(store);
    const isPausedByInconclusive = (order) => {
      const inc = currentInconclusiveState(order);
      return Boolean(inc && [INCONCLUSIVE_STATUSES.INCONCLUSIVE, INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED]
        .includes(inc.status));
    };
    const WAITING_COMPENSATION_DETAILS = new Set([
      'dependencies_waiting',
      'verification_waiting',
      'triage_waiting',
      'rework_waiting',
    ]);
    const isHandledBySlaRecovery = (order) => {
      const rec = currentSlaRecovery(order);
      if (!rec) return false;
      if (['probing', 'compensating', 'blocked_by_gate', 'bounded_handoff'].includes(rec.status)) return true;
      if (rec.status === 'compensated') {
        return !WAITING_COMPENSATION_DETAILS.has(rec.compensationDetail);
      }
      return false;
    };
    const defaultSafeCompensationExecutor = async ({ room, order }) => {
      await loadMaps();
      const beforeGenKey = workOrderGeneration(order).key;
      const didTransition = async () => {
        if (typeof store.getWorkOrder !== 'function') return true;
        const refreshed = await store.getWorkOrder(room.sessionId, order.workOrderId);
        return Boolean(refreshed && workOrderGeneration(refreshed).key !== beforeGenKey);
      };
      if (order.status === 'queued_blocked' && typeof promoteQueuedBlockedWorkOrder === 'function') {
        const promoted = await promoteQueuedBlockedWorkOrder(store, room.sessionId, order.workOrderId, { nowMs, hostMap, nodeMap });
        const refreshed = typeof store.getWorkOrder === 'function'
          ? await store.getWorkOrder(room.sessionId, order.workOrderId)
          : null;
        if (['dependency_permanently_blocked', 'archived_phase_frozen', 'superseded'].includes(refreshed?.closedReason)) {
          return { detail: 'retired_queued_blocked' };
        }
        const dispatched = promoted?.state === 'dispatched' || refreshed?.status === 'running';
        return { detail: dispatched ? 'promoted_queued_blocked' : 'dependencies_waiting' };
      }
      if (order.verificationReworkPending && typeof returnVerifierRework === 'function') {
        const member = loadMembers().find((m) => m.memberId === room.memberId);
        if (!member) throw new Error('Verification rework owner is unavailable.');
        const reworkHostId = order.verifierHostId || room.hostId || '';
        await returnVerifierRework(store, order, {
          ok: true, actorType: 'host', member, hostId: reworkHostId,
          delegatedBySuperMaster: true, dispatchSource: 'lead_auto', requestedByHostId: reworkHostId,
        });
        return { detail: (await didTransition()) ? 'dispatched_verifier_rework' : 'rework_waiting' };
      }
      if ((order.triageState === LEAD_TRIAGE || order.verificationStatus === LEAD_TRIAGE
        || order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) && typeof wakeTriage === 'function') {
        await wakeTriage(store, order, { nowMs });
        return { detail: (await didTransition()) ? 'woke_lead_triage' : 'triage_waiting' };
      }
      if (order.dispatchedBySuperMasterSessionId
        && ['pending_delivery', 'pending_verification'].includes(order.verificationStatus)
        && typeof triggerSuperMasterWorkOrderVerification === 'function') {
        await triggerSuperMasterWorkOrderVerification(store, room.sessionId, order);
        return { detail: (await didTransition()) ? 'triggered_verification' : 'verification_waiting' };
      }
      if (order.followupHook && !['disposed', 'cancelled', 'blocked'].includes(order.followupHook.status)
        && typeof reconcileFollowup === 'function') {
        await reconcileFollowup(store, order, nowMs);
        return { detail: 'reconciled_followup' };
      }
      return { detail: 'recorded_safe_compensation_ready' };
    };
    const postMergeOrders = new Map();
    const queuePostMerge = (order) => {
      if (process.env.HUB_PUBLIC_URL && needsPostMergeReconciliation(order)) {
        postMergeOrders.set(JSON.stringify([order.roomId, order.workOrderId]), order);
      }
    };
    const flushPostMerge = async () => {
      if (!postMergeOrders.size) return;
      checkpoint.postMergeRefs = [...postMergeOrders.keys()].slice(0, 24).map((key) => JSON.parse(key));
      try {
        const budget = AbortSignal.timeout(2500);
        await runPostMergeDeployCoordinator({
          store, orders: [...postMergeOrders.values()], nowMs, signal: abortSignal ? AbortSignal.any([budget, abortSignal]) : budget,
        });
      } catch (error) {
        if (stopped()) throw error;
        console.warn('[post-merge] Reconciliation deferred to the next room sweep.', redact(error.message, 160));
      }
      delete checkpoint.postMergeRefs;
      postMergeOrders.clear();
    };
    const runMergeReceipt = async (order) => {
      if (['waiting_sync_ci', 'sync_ready'].includes(order.mergeState.status)) await loadMaps();
      const host = hostMap?.get(order.mergeState.hostId);
      return reconcileMergeReceipt({
        store, order, nowMs, send: sendToGroup,
        hosts: host ? [{ ...host, online: isHostOnline(host, nowMs) }] : [],
      });
    };
    const reconcileAppends = async (room, order) => {
      const next = await reconcileWorkOrderLiveness(store, room.sessionId, order, nowMs, { hostMap, appendOnly: true });
      const advanced = workOrderGeneration(next).key !== workOrderGeneration(order).key;
      if (advanced) workOrdersReconciled += 1;
      return { next, advanced };
    };
    const runFollowupReconcile = async (order) => {
      if (!order?.followupHook || ['disposed', 'cancelled', 'blocked'].includes(order.followupHook.status)) return;
      if (typeof flushFollowupBatches === 'function') {
        checkpoint.followups.push([order.roomId, order.workOrderId]);
      } else if (typeof reconcileFollowup === 'function') {
        await reconcileFollowup(store, order, nowMs);
      }
    };
    async function reconcileOrder(room, wo, { appendOnly = false } = {}) {
      if (wo.stoppedAt || wo.verificationStatus === 'stopped') return;
      if (isRetiredWorkOrder(wo)) {
        await runFollowupReconcile(wo);
        return;
      }
      queuePostMerge(wo);
      const verificationRetry = !appendOnly && (isVerificationBaseRetryDue(wo, nowMs) || canRescheduleVerifier(wo, nowMs))
        && (wo.dispatchedBySuperMasterSessionId || wo.ownerKind === 'super_master');
      const failureKey = `${room.sessionId}:${wo.workOrderId || ''}`;
      const woVersion = String(wo.updatedAt || '');
      const priorFailure = failureMap.get(failureKey);
      if (priorFailure?.updatedAt === woVersion
        && nowMs < priorFailure.nextRetryAt) {
        workOrdersSkipped += 1;
        return;
      }
      try {
        if (wo.verificationStatus === VERIFIER_ROUTE_UNAVAILABLE) {
          await runFollowupReconcile(wo);
          failureMap.delete(failureKey);
          return;
        }
        if (verificationRetry) {
          const result = await triggerSuperMasterWorkOrderVerification(store, room.sessionId, wo, { nowMs });
          const next = result?.workOrder;
          if (next && (next.updatedAt !== wo.updatedAt || workOrderGeneration(next).key !== workOrderGeneration(wo).key)) {
            workOrdersReconciled += 1;
          }
          await runFollowupReconcile(next || wo);
          failureMap.delete(failureKey);
          return;
        }
        await loadMaps();
        if (appendOnly) {
          await reconcileAppends(room, wo);
          failureMap.delete(failureKey);
          return;
        }
        if (wo.status === 'queued_blocked') {
          if (typeof promoteQueuedBlockedWorkOrder === 'function') {
            const promoted = await promoteQueuedBlockedWorkOrder(store, room.sessionId, wo.workOrderId, {
              nowMs, hostMap, nodeMap,
            });
            if (promoted?.changed) workOrdersReconciled += 1;
          }
          failureMap.delete(failureKey);
          return;
        }
        let next = wo;
        if (wo.status === 'running') {
          next = await reconcileWorkOrderLiveness(store, room.sessionId, wo, nowMs, { hostMap });
        } else if (wo.mergeState) {
          next = await runMergeReceipt(wo);
          if (!next) return;
        }
        if (next !== wo) queuePostMerge(next);
        checkDeadline();
        if (next && (next.updatedAt !== wo.updatedAt || workOrderGeneration(next).key !== workOrderGeneration(wo).key)) {
          workOrdersReconciled += 1;
        }
        if (next.triageState === LEAD_TRIAGE && next.verificationStatus === LEAD_TRIAGE) {
          await wakeTriage(store, next, { nowMs });
        } else if (next.verificationStatus === LEAD_TRIAGE_INCOMPLETE) {
          // Only retry handbacks recorded by this flow; legacy rows are scan-only.
          if (isLeadTriageHandbackRetryDue(next, nowMs)
            && (next.dispatchedBySuperMasterSessionId || next.ownerKind === 'super_master')) await wakeTriage(store, next, { nowMs });
          else await runFollowupReconcile(next);
        } else if (hasAutonomyExhaustionSignal(next)) {
          await triggerSuperMasterWorkOrderVerification(store, room.sessionId, next);
        } else {
          let handledTimeout = false;
          if (next.dispatchedBySuperMasterSessionId || next.ownerKind === 'super_master') {
            if (isWorkOrderTimeout(next) && !next.supersededBy
              && ['', 'implementation', 'refactor'].includes(next.taskType || next.configSnapshot?.taskType || '')
              && next.configSnapshot?.executionMode !== 'readonly'
              && !(next.appends || []).some((append) => ['running', 'queued'].includes(append.status))) {
              await triggerSuperMasterWorkOrderVerification(store, room.sessionId, next);
              handledTimeout = true;
            } else {
              if (next.verificationAlertPending && next.verificationStatus === 'escalated') {
                await notifyVerificationEscalation(store, next, sendToGroup);
              }
              if (next.verificationReworkPending) {
                const member = loadMembers().find((m) => m.memberId === room.memberId);
                if (!member) throw new Error('Verification rework owner is unavailable.');
                const reworkHostId = next.verifierHostId || room.hostId || '';
                await returnVerifierRework(store, next, {
                  ok: true, actorType: 'host', member, hostId: reworkHostId,
                  delegatedBySuperMaster: true, dispatchSource: 'lead_auto', requestedByHostId: reworkHostId,
                });
              } else if (!['running', 'queued', 'retrying'].includes(next.status)
                && ['pending_delivery', 'pending_verification'].includes(next.verificationStatus)) {
                await triggerSuperMasterWorkOrderVerification(store, room.sessionId, next);
              } else if (next.verificationStatus === 'verifying') {
                await reconcileVerificationRun({
                  store, workOrder: next, hosts: Array.from(hostMap.values()).map((h) => ({ ...h, online: isHostOnline(h, nowMs) })),
                  send: sendToGroup, nowMs, wakeTriage: (order) => wakeTriage(store, order),
                });
              }
            }
          }
          if (!handledTimeout) await runFollowupReconcile(next);
        }
        failureMap.delete(failureKey);
      } catch (error) {
        if (stopped()) throw error;
        const safeError = redact(error?.message || String(error || 'work order reconciliation failed'), 240);
        const prevCount = priorFailure && priorFailure.updatedAt === woVersion ? priorFailure.failures : 0;
        const failures = prevCount + 1;
        const exhausted = !verificationRetry && failures >= WORK_ORDER_RECONCILE_MAX_FAILURES;
        const backoffMs = Math.min(
          WORK_ORDER_RECONCILE_MAX_BACKOFF_MS,
          WORK_ORDER_RECONCILE_BACKOFF_BASE_MS * (2 ** (failures - 1)),
        );
        failureMap.set(failureKey, {
          failures,
          lastError: safeError,
          lastFailedAt: nowMs,
          nextRetryAt: exhausted ? Infinity : nowMs + backoffMs,
          exhausted,
          updatedAt: woVersion,
        });
        const record = {
          roomId: redact(room.sessionId, 100),
          workOrderId: redact(wo.workOrderId, 100),
          error: safeError,
          failures,
          exhausted,
        };
        workOrderErrors.push(record);
        console.warn('[room.reconciler] Work order reconciliation failed; isolated from sweep.', record);
      }
    }

    let followupBudgetMs = ROOM_SWEEP_FOLLOWUP_BUDGET_MS;
    async function flushCheckpointedFollowups() {
      checkDeadline();
      const startedAt = Date.now();
      const flushDeadline = sliceDeadline(followupBudgetMs);
      if (flushDeadline <= startedAt) {
        checkpoint.followups = [];
        return;
      }
      // Re-read durable hooks on resume. The checkpoint holds only a bounded set of IDs, not payloads.
      const readDeadline = Math.min(flushDeadline, startedAt + ROOM_SWEEP_FOLLOWUP_READ_MS);
      const loaded = await Promise.allSettled(checkpoint.followups.map(([roomId, orderId]) =>
        withRoomSweepDeadline(readDeadline, async (signal) => {
          signal.throwIfAborted();
          const order = await store.getWorkOrder(roomId, orderId);
          signal.throwIfAborted();
          return order;
        })));
      const groups = new Map();
      const deferredRooms = new Set(slowRooms.keys());
      for (let i = 0; i < loaded.length; i++) {
        const result = loaded[i];
        const ref = checkpoint.followups[i];
        if (result.status === 'rejected') {
          const [roomId, workOrderId] = ref;
          deferredRooms.add(roomId);
          console.warn('[room.reconciler] Follow-up read deferred to the next room scan.',
            redact(roomId, 100), redact(workOrderId, 100), redact(result.reason?.message || String(result.reason), 240));
          continue;
        }
        const order = result.value;
        if (!order?.followupHook) continue;
        const key = batchScopeKeyOf(order, order.followupHook);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(order);
      }
      checkDeadline();
      const isReadyFollowup = (order) => {
        const h = order?.followupHook;
        if (!h || isOrderStoppedOrSuperseded(order) || shouldDeferFollowup(order, nowMs)) return false;
        if (h.status === 'wake_pending') {
          return !(Number(h.wakeLeaseUntil || 0) > nowMs) && !(Number(h.fallbackBackoffUntil || 0) > nowMs);
        }
        if (h.status === 'registered') {
          const ev = evaluateAuthoritativeTrigger(order, h, nowMs);
          return Boolean(ev && !ev.cancel);
        }
        return false;
      };
      const isDueUrgent = (order) => isReadyFollowup(order) && isUrgentFollowupTrigger(order, order.followupHook);
      const queuedAtMsOf = (order) => (order.followupHook.status === 'registered'
        ? nowMs
        : (Number(order.followupHook.wakeQueuedAtMs) || Date.parse(order.followupHook.updatedAt || '') || nowMs));
      const sortedGroups = Array.from(groups)
        .map(([key, orders]) => {
          const ready = orders.filter(isReadyFollowup);
          const urgentReady = ready.filter((o) => isUrgentFollowupTrigger(o, o.followupHook));
          const timingPool = urgentReady.length > 0 ? urgentReady : ready;
          const oldestMs = timingPool.length ? Math.min(...timingPool.map(queuedAtMsOf)) : Infinity;
          return {
            key, orders,
            hasUrgent: urgentReady.length > 0 ? 0 : 1,
            oldestMs,
            readyCount: ready.length,
          };
        })
        .sort((a, b) => (a.hasUrgent - b.hasUrgent) || (a.oldestMs - b.oldestMs) || (b.readyCount - a.readyCount));
      const runBatchNative = async (batchNative) => {
        if (batchNative.length === 0) return;
        await flushFollowupBatches(store, batchNative, nowMs, { deferredRooms });
        checkDeadline();
        if (typeof detectMissedFollowups === 'function') {
          await detectMissedFollowups(store, batchNative, nowMs, { deferredRooms });
        }
        checkDeadline();
      };
      const runLegacy = async (legacy) => {
        if (legacy.length >= 2) {
          await flushFollowupBatches(store, legacy, nowMs, { deferredRooms, immediateBacklog: true });
          checkDeadline();
          if (typeof detectMissedFollowups === 'function') {
            await detectMissedFollowups(store, legacy, nowMs, { deferredRooms, immediateBacklog: true });
          }
          checkDeadline();
        } else if (legacy.length === 1) {
          if (typeof reconcileFollowup === 'function') {
            await reconcileFollowup(store, legacy[0], nowMs);
          } else {
            await flushFollowupBatches(store, legacy, nowMs, { deferredRooms });
            checkDeadline();
            if (typeof detectMissedFollowups === 'function') {
              await detectMissedFollowups(store, legacy, nowMs, { deferredRooms });
            }
          }
          checkDeadline();
        }
      };
      for (const { key, orders } of sortedGroups) {
        checkDeadline();
        if (Date.now() >= flushDeadline) break;
        const prior = followupBackoffs.get(key);
        if (prior?.retryAtMs > nowMs) continue;
        const batchNative = orders.filter((order) => order.followupHook?.wakeOnTerminal);
        const legacy = orders.filter((order) => order.followupHook && !order.followupHook.wakeOnTerminal);
        try {
          await withRoomSweepDeadline(Math.min(flushDeadline, Date.now() + ROOM_SWEEP_FOLLOWUP_GROUP_MS), async (signal) => {
            signal.throwIfAborted();
            if (legacy.some(isDueUrgent) && !batchNative.some(isDueUrgent)) {
              await runLegacy(legacy);
              await runBatchNative(batchNative);
            } else {
              await runBatchNative(batchNative);
              await runLegacy(legacy);
            }
            signal.throwIfAborted();
          });
          followupBackoffs.delete(key);
        } catch (error) {
          if (stopped()) throw error;
          const failures = (prior?.failures || 0) + 1;
          followupBackoffs.delete(key);
          followupBackoffs.set(key, { failures, retryAtMs: Date.now() + Math.min(
            WORK_ORDER_RECONCILE_MAX_BACKOFF_MS, ROOM_SWEEP_INTERVAL_MS * (2 ** (failures - 1)),
          ) });
          console.warn('[room.reconciler] Follow-up flush deferred independently of room orders.',
            redact(orders[0].roomId, 100), failures, redact(error?.message || String(error), 240));
        }
      }
      // Unflushed hooks remain in storage and are rediscovered by subsequent order scans.
      checkpoint.followups = [];
      followupBudgetMs -= Date.now() - startedAt;
    }

    async function scanOrders(room) {
      if (!room || typeof store.listWorkOrders !== 'function') {
        slowRooms.delete(checkpoint.roomId);
        checkpoint.handoff = null;
        checkpoint.afterOrderId = '';
        checkpoint.stage = 'rooms';
        return;
      }

      const saveDueState = async (patch) => {
        try {
          await persistDueSweepState(store, room, patch, nowMs);
        } catch (error) {
          if (stopped()) throw error;
          recordIsolatedError({ roomId: redact(room.sessionId, 100), error: redact(error?.message || String(error), 240) });
        }
      };

      const runIsolatedMergeReceipt = async (order) => {
        try {
          await runMergeReceipt(order);
        } catch (error) {
          if (stopped()) throw error;
          recordIsolatedError({
            roomId: redact(room.sessionId, 100),
            workOrderId: redact(order.workOrderId, 100),
            error: redact(error?.message || String(error || 'merge receipt reconciliation failed'), 240),
          });
        }
      };

      // Phase 1: Priority due-first pass with reserved capacity (prevents page-1 backlog or read faults from starving tail-page P0s).
      const initialRegularCursor = checkpoint.afterOrderId || room.dueSweep?.regularAfterOrderId || '';
      const handoffSnapshot = checkpoint.handoff
        ? { afterOrderId: checkpoint.handoff.afterOrderId || '', remaining: Math.max(0, Number(checkpoint.handoff.remaining || 0)) }
        : null;
      const discovery = await collectDuePriorityCandidates({
        store,
        room,
        nowMs,
        hostMap,
        getHostMap: async () => {
          await loadMaps();
          return hostMap;
        },
        isHostOnline,
        pageSize: discoveryPageSize,
        maxDiscoveryPages: dueCfg.maxDiscoveryPages,
        discoveryDeadlineAtMs: sliceDeadline(ROOM_SWEEP_DISCOVERY_MS),
        regularAfterOrderId: initialRegularCursor,
        regularBufferLimit: Math.max(regularActiveBudget * 4, discoveryPageSize * 2),
        handoffAfterOrderId: handoffSnapshot ? handoffSnapshot.afterOrderId : null,
        handoffLimit: handoffSnapshot ? handoffSnapshot.remaining : 0,
        abortSignal,
        checkDeadline,
        onError: recordIsolatedError,
      });
      for (const key of Object.keys(stateCounts)) {
        stateCounts[key] += discovery.stateCounts[key] || 0;
      }
      dueDiscovered += discovery.dueCandidates.length;
      const discoveryState = {
        trackedDueIds: discovery.nextTrackedIds,
        discoveryAfterOrderId: discovery.nextDiscoveryAfterOrderId,
        stateCounts: discovery.stateCounts,
      };
      // A scan can discover retries and wrap back to the same cursor before order processing stalls.
      if (discoveryState.discoveryAfterOrderId !== (room.dueSweep?.discoveryAfterOrderId || '')
        || !isDeepStrictEqual(discoveryState.trackedDueIds, room.dueSweep?.trackedDueIds || [])) {
        await saveDueState(discoveryState);
      }

      // Skip ALL discovered due candidates (including deferred overflow past maxDuePerTick) in Phase 2
      // so overflow P0s never bypass Inconclusive / SLA safety gates via Phase 2 reconcileOrder.
      const allDueIds = new Set(discovery.dueCandidates.map((entry) => entry.order.workOrderId));
      const processedDueIds = new Set();
      const firstVerificationRetry = discovery.dueCandidates.find((entry) => isDueVerificationRetry(entry.meta));
      const dueSlice = firstVerificationRetry
        ? [firstVerificationRetry, ...discovery.dueCandidates.filter((entry) => entry !== firstVerificationRetry).slice(0, maxDuePerTick - 1)]
        : discovery.dueCandidates.slice(0, maxDuePerTick);
      const safeCompensationExecutor = dueCfg.executeSafeCompensation || defaultSafeCompensationExecutor;

      for (const { order: candidate, meta } of dueSlice) {
        checkDeadline();
        processedDueIds.add(candidate.workOrderId);
        dueProcessed += 1;
        try {
          if (isDueVerificationRetry(meta)) {
            await reconcileOrder(room, candidate);
            if (checkpoint.followups.length >= ROOM_SWEEP_MAX_FOLLOWUPS) await flushCheckpointedFollowups();
            continue;
          }
          await loadMaps();
          let current = candidate;
          let effectiveMeta = meta;
          const initialUpdatedAt = candidate.updatedAt;
          const initialGenKey = workOrderGeneration(candidate).key;
          let handoffReadFailed = false;
          const retryHandoffRead = isHandoffReadInconclusive(current) && isInconclusiveDue(current, nowMs);
          if ((!currentInconclusiveState(current) || retryHandoffRead) && isMissedHandoffDue(current, nowMs, room)) {
            let reservedRetry = null;
            let allowHandoffTry = true;
            if (retryHandoffRead) {
              const reservation = await reserveHandoffReadRetry({
                store,
                room,
                order: current,
                nowMs,
                windowMs: dueCfg.inconclusiveWindowMs,
                maxAttempts: dueCfg.maxInconclusiveAttempts,
                backoffBaseMs: dueCfg.inconclusiveBackoffBaseMs,
                authorizeOwner: dueCfg.authorizeOwner,
              });
              current = reservation.workOrder || current;
              reservedRetry = reservation.reservedState;
              allowHandoffTry = reservation.proceed;
              if (reservation.exhausted) {
                inconclusiveUpdated += 1;
                workOrdersReconciled += 1;
                continue;
              }
            }
            if (allowHandoffTry) {
              await reconcileMissedHandoff({
                store,
                room,
                order: current,
                nowMs,
                loadNodeAndHostMaps,
                wakeTriage,
                resumePreparation: triggerSuperMasterWorkOrderVerification,
                send: sendToGroup,
                onReadError: async (readErr) => {
                  if (stopped()) throw readErr;
                  handoffReadFailed = true;
                  if (reservedRetry) {
                    const exhausted = reservedRetry.attempts >= reservedRetry.maxAttempts
                      || nowMs >= Date.parse(reservedRetry.deadlineAt);
                    if (exhausted) {
                      const at = new Date(nowMs).toISOString();
                      await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
                        if (!latest.inconclusiveState
                          || latest.inconclusiveState.generationKey !== reservedRetry.generationKey
                          || latest.inconclusiveState.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE
                          || latest.inconclusiveState.attempts !== reservedRetry.attempts) {
                          return { abort: true };
                        }
                        return {
                          patch: {
                            inconclusiveState: {
                              ...latest.inconclusiveState,
                              status: INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED,
                              exhaustedAt: at,
                              nextCheckAt: '',
                              disposition: 'unconfirmed_bounded_handoff',
                              nextAction: 'inspect_unconfirmed_evidence',
                            },
                          },
                        };
                      });
                    }
                    return;
                  }
                  const entered = await enterInconclusiveState({
                    store,
                    room,
                    order: current,
                    reason: 'source_unreadable',
                    evidenceGaps: ['handoff_exit_or_receipt'],
                    nowMs,
                    windowMs: dueCfg.inconclusiveWindowMs,
                    maxAttempts: dueCfg.maxInconclusiveAttempts,
                    authorizeOwner: dueCfg.authorizeOwner,
                  });
                  // Reserve attempt #1 with backoff so transient read errors retry cleanly on the next tick.
                  await reserveHandoffReadRetry({
                    store,
                    room,
                    order: entered.workOrder,
                    nowMs,
                    windowMs: dueCfg.inconclusiveWindowMs,
                    maxAttempts: dueCfg.maxInconclusiveAttempts,
                    backoffBaseMs: dueCfg.inconclusiveBackoffBaseMs,
                    authorizeOwner: dueCfg.authorizeOwner,
                  });
                },
              });
              checkDeadline();
              current = (await store.getWorkOrder(room.sessionId, current.workOrderId)) || current;
              if (!handoffReadFailed && reservedRetry) {
                const at = new Date(nowMs).toISOString();
                const cleared = await store.mutateWorkOrder(current.roomId, current.workOrderId, (latest) => {
                  const inc = latest.inconclusiveState;
                  if (!inc || inc.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE
                    || inc.generationKey !== reservedRetry.generationKey
                    || inc.attempts !== reservedRetry.attempts
                    || !Array.isArray(inc.evidenceGaps)
                    || !inc.evidenceGaps.includes('handoff_exit_or_receipt')) {
                    return { abort: true };
                  }
                  const genChanged = workOrderGeneration(latest).key !== reservedRetry.generationKey;
                  return {
                    patch: {
                      inconclusiveState: (genChanged && !isMissedHandoffDue(latest, nowMs, room)) ? {
                        ...inc,
                        status: INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED,
                        evidenceGaps: [],
                        nextCheckAt: '',
                        lastCheckedAt: at,
                        disposition: 'converged_handoff_recovered',
                        nextAction: 'none',
                      } : null,
                    },
                  };
                });
                current = cleared.workOrder || current;
              }
              if (current.updatedAt !== initialUpdatedAt) workOrdersReconciled += 1;
              if (handoffReadFailed) {
                inconclusiveUpdated += 1;
                continue;
              }
              if (workOrderGeneration(current).key !== initialGenKey) {
                continue;
              }
              // Always recompute classification after handoff handling (writes in the same ms share updatedAt).
              effectiveMeta = classifyDueWorkOrder(current, nowMs, hostMap, isHostOnline, room);
            }
          }
          if (canRecoverRunningAppend(current)) {
            const { next, advanced } = await reconcileAppends(room, current);
            current = next;
            checkDeadline();
            if (advanced) continue;
            effectiveMeta = classifyDueWorkOrder(current, nowMs, hostMap, isHostOnline, room);
          }
          // Let deterministic verifier deadline timeout run when verifier host is online before SLA backstop probes.
          if (!isPausedByInconclusive(current)
            && current.verificationStatus === 'verifying'
            && (current.dispatchedBySuperMasterSessionId || current.ownerKind === 'super_master')
            && Date.parse(current.verificationDeadlineAt) <= nowMs
            && isHostOnline(hostMap.get(current.verifierHostId), nowMs)) {
            await reconcileVerificationRun({
              store,
              workOrder: current,
              hosts: Array.from(hostMap.values()).map((h) => ({ ...h, online: isHostOnline(h, nowMs) })),
              send: sendToGroup,
              nowMs,
              wakeTriage: (order) => wakeTriage(store, order),
            });
            checkDeadline();
            current = (await store.getWorkOrder(room.sessionId, current.workOrderId)) || current;
            if (workOrderGeneration(current).key !== initialGenKey) {
              workOrdersReconciled += 1;
              continue;
            }
            effectiveMeta = classifyDueWorkOrder(current, nowMs, hostMap, isHostOnline, room);
          }
          // Let deterministic serial verification timeout run before SLA backstop probes.
          if (!isPausedByInconclusive(current)
            && hasActiveSerialVerification(current)
            && (current.dispatchedBySuperMasterSessionId || current.ownerKind === 'super_master')
            && Date.parse(current.verificationSerial.deadlineAt) <= nowMs
            && typeof triggerSuperMasterWorkOrderVerification === 'function') {
            await triggerSuperMasterWorkOrderVerification(store, room.sessionId, current);
            checkDeadline();
            current = (await store.getWorkOrder(room.sessionId, current.workOrderId)) || current;
            if (workOrderGeneration(current).key !== initialGenKey) {
              workOrdersReconciled += 1;
              continue;
            }
            effectiveMeta = classifyDueWorkOrder(current, nowMs, hostMap, isHostOnline, room);
          }
          // Avoid trapping active deferred dueHandback orders in SLA probing while parent Super Master is busy.
          const deferredHandbackDue = current.verificationStatus === LEAD_TRIAGE_INCOMPLETE
            && !currentSlaRecovery(current)
            && (isMissedHandoffDue(current, nowMs, room) || isLeadTriageHandbackRetryDue(current, nowMs));
          let handledBySla = false;
          if (!deferredHandbackDue && (effectiveMeta.slaBreached || Boolean(currentSlaRecovery(current)))) {
            const slaRes = await reconcileSlaOverdueWorkOrder({
              store,
              room,
              order: current,
              hostMap,
              isHostOnline,
              evidenceReaders: dueCfg.evidenceReaders,
              executeSafeCompensation: safeCompensationExecutor,
              authorizeOwner: dueCfg.authorizeOwner,
              nowMs,
              recoveryWindowMs: dueCfg.slaRecoveryWindowMs,
              defaultBudget: dueCfg.defaultSlaRecoveryBudget,
              inconclusiveWindowMs: dueCfg.inconclusiveWindowMs,
              maxInconclusiveAttempts: dueCfg.maxInconclusiveAttempts,
              backoffBaseMs: dueCfg.inconclusiveBackoffBaseMs,
            });
            current = slaRes.workOrder || current;
            handledBySla = slaRes.mode !== 'none' && slaRes.mode !== 'resolved_completed';
            if (slaRes.created) slaRecoveriesCreated += 1;
            if (slaRes.compensated) compensationsExecuted += 1;
            if (current.updatedAt !== initialUpdatedAt) workOrdersReconciled += 1;
          } else if (effectiveMeta.hasActiveInconclusive || effectiveMeta.hostDisconnected
            || (effectiveMeta.missingCallback && !isMissedHandoffDue(current, nowMs, room))) {
            const incRes = await reconcileInconclusiveWorkOrder({
              store,
              room,
              order: current,
              hostMap,
              isHostOnline,
              evidenceReaders: dueCfg.evidenceReaders,
              authorizeOwner: dueCfg.authorizeOwner,
              nowMs,
              windowMs: dueCfg.inconclusiveWindowMs,
              maxAttempts: dueCfg.maxInconclusiveAttempts,
              backoffBaseMs: dueCfg.inconclusiveBackoffBaseMs,
            });
            current = incRes.workOrder || current;
            if (incRes.changed) {
              inconclusiveUpdated += 1;
              workOrdersReconciled += 1;
            }
          }
          checkDeadline();
          if (isPausedByInconclusive(current) || handledBySla || isHandledBySlaRecovery(current)) {
            if (current.mergeState) {
              await runIsolatedMergeReceipt(current);
            }
            continue;
          }
          await reconcileOrder(room, current);
          abortSignal?.throwIfAborted();
          if (checkpoint.followups.length >= ROOM_SWEEP_MAX_FOLLOWUPS) await flushCheckpointedFollowups();
        } catch (error) {
          if (stopped()) throw error;
          recordIsolatedError({
            roomId: redact(room.sessionId, 100),
            workOrderId: redact(candidate.workOrderId, 100),
            error: redact(error?.message || String(error || 'due work order reconciliation failed'), 240),
          });
        }
      }

      // Independent 15-minute handoff page decoupled from regularAfterOrderId so middle pages are never skipped.
      if (checkpoint.handoff) {
        const handoff = checkpoint.handoff;
        const processHandoff = async (orders) => {
          for (const order of orders) {
            checkDeadline();
            if (handoff.remaining <= 0) break;
            if (!allDueIds.has(order.workOrderId) && !isStrandedVerifierRecovery(order, nowMs)
              && !isPausedByInconclusive(order) && !isHandledBySlaRecovery(order)) {
              await reconcileMissedHandoff({
                store, room, order, nowMs, loadNodeAndHostMaps, wakeTriage,
                resumePreparation: triggerSuperMasterWorkOrderVerification, send: sendToGroup,
              });
              checkDeadline();
            }
            handoff.afterOrderId = order.workOrderId;
            handoff.remaining -= 1;
          }
        };
        await processHandoff(discovery.bufferedHandoff);
        let overflow = discovery.handoffOverflowSeen;
        let reachedEnd = discovery.handoffReachedEnd;
        if (!overflow && !reachedEnd) {
          const limit = handoff.remaining + 1;
          const page = await listWorkOrdersPageIsolated(store, room.sessionId, limit, {
            sweepAfterId: handoff.afterOrderId, abortSignal, onError: recordIsolatedError,
          });
          await processHandoff(page.orders);
          overflow = page.hasMore || page.orders.length === limit;
          reachedEnd = !page.failed && !overflow;
        }
        if (overflow) {
          checkDeadline();
          await finishHandoffPage(store, room, nowMs, handoff.afterOrderId);
          checkpoint.handoff = null;
        } else if (reachedEnd && handoff.afterOrderId) {
          checkDeadline();
          await finishHandoffPage(store, room, nowMs, '');
          checkpoint.handoff = null;
        }
      }

      // Phase 2: Resumable regular reconciliation pass using remaining capacity.
      let regularCursor = initialRegularCursor;
      let regularActiveReconciled = 0;
      let reachedEndOfRoom = false;
      const processRegularBatch = async (orders) => {
        for (let order of orders) {
          checkDeadline();
          try {
            const repaired = await reconcileClosedHumanBoundary(store, order);
            if (repaired) {
              order = repaired;
              workOrdersReconciled += 1;
            }
          } catch (error) {
            if (stopped()) throw error;
            recordIsolatedError({
              roomId: redact(room.sessionId, 100), workOrderId: redact(order.workOrderId, 100),
              error: redact(error.message, 240),
            });
          }
          regularCursor = order.workOrderId;
          checkpoint.afterOrderId = order.workOrderId;
          if (!allDueIds.has(order.workOrderId)) {
            if (order.verificationStatus === VERIFIER_ROUTE_UNAVAILABLE) {
              await reconcileOrder(room, order);
              checkDeadline();
              if (checkpoint.followups.length >= ROOM_SWEEP_MAX_FOLLOWUPS) await flushCheckpointedFollowups();
              continue;
            }
            if ((hasPendingVerificationBaseRetry(order) && !isVerificationBaseRetryDue(order, nowMs))
              || (isWaitingForVerifier(order) && !canRescheduleVerifier(order, nowMs))) continue;
            const verificationRetry = isVerificationBaseRetryDue(order, nowMs) || canRescheduleVerifier(order, nowMs);
            if (!verificationRetry && (isPausedByInconclusive(order) || isHandledBySlaRecovery(order))) {
              if (canRecoverRunningAppend(order)) {
                await reconcileOrder(room, order, { appendOnly: true });
              } else if (order.mergeState) {
                await runIsolatedMergeReceipt(order);
              }
            } else {
              const sweepState = classifyWorkOrderSweepState(order);
              await reconcileOrder(room, order);
              abortSignal?.throwIfAborted();
              if (sweepState !== WORK_ORDER_SWEEP_STATES.TERMINAL) {
                regularActiveReconciled += 1;
                if (regularActiveReconciled >= regularActiveBudget) {
                  return true;
                }
              }
            }
          }
          checkDeadline();
          if (checkpoint.followups.length >= ROOM_SWEEP_MAX_FOLLOWUPS) await flushCheckpointedFollowups();
        }
        return false;
      };

      const budgetHitInBuffer = await processRegularBatch(discovery.bufferedRegular || []);
      if (!budgetHitInBuffer) {
        if (discovery.bufferedRegularComplete) {
          reachedEndOfRoom = Boolean(discovery.scanReachedEnd);
        } else {
          if (discovery.bufferedRegularLastId > regularCursor) {
            regularCursor = discovery.bufferedRegularLastId;
          }
          while (true) {
            checkDeadline();
            const pageStartCursor = regularCursor;
            const page = await listWorkOrdersPageIsolated(store, room.sessionId, ROOM_SWEEP_PAGE_SIZE, {
              sweepAfterId: pageStartCursor,
              abortSignal,
              onError: recordIsolatedError,
            });
            const budgetReached = await processRegularBatch(page.orders);
            if (budgetReached) break;
            if (!page.hasMore || page.lastId <= pageStartCursor) {
              reachedEndOfRoom = !page.failed;
              break;
            }
            regularCursor = page.lastId;
          }
        }
      }

      const nextRegularCursor = reachedEndOfRoom ? '' : regularCursor;
      if (room.dueSweep || discovery.nextTrackedIds.length > 0 || discovery.nextDiscoveryAfterOrderId || nextRegularCursor) {
        checkDeadline();
        await saveDueState({
          ...discoveryState,
          regularAfterOrderId: nextRegularCursor,
        });
      }
      slowRooms.delete(checkpoint.roomId);
      checkpoint.handoff = null;
      checkpoint.afterOrderId = '';
      checkpoint.stage = 'rooms';
    }

    let batchTurnId = '';
    async function scanRoom(room) {
      if (checkpoint.stage === 'batch') {
        batchTurnId = '';
        if (batchExpired(room)) {
          await loadMaps();
          try {
            const reconciled = await reconcileRoomBatchTimeout(store, room, {
              hostMap, nodeMap, nowMs, noteSummaryDispatch: (turnId) => { batchTurnId = turnId; },
            });
            if (reconciled) triggered += 1;
          } catch (error) {
            if (stopped()) throw error;
            console.warn('[room.reconciler] Room batch timeout deferred.', redact(room.sessionId, 100), redact(error.message, 240));
          }
          checkDeadline();
        }
        swept += 1;
        checkpoint.stage = 'orders';
      }
      await scanOrders(room);
    }

    let nextCursor = null;
    let interrupted = false;
    try {
      checkDeadline();
      if (checkpoint.postMergeRefs?.length) {
        const resumed = await Promise.all(checkpoint.postMergeRefs.map(([roomId, workOrderId]) => store.getWorkOrder(roomId, workOrderId)));
        resumed.forEach(queuePostMerge);
        delete checkpoint.postMergeRefs;
        await flushPostMerge();
      }
      if (checkpoint.followups.length) await flushCheckpointedFollowups();
      if (checkpoint.stage === 'batch' || checkpoint.stage === 'orders') {
        await scanRoom(await store.getSession(checkpoint.roomId));
      }
      while (checkpoint.stage === 'rooms') {
        checkDeadline();
        const rooms = await store.listSessionsForMember('', true, {
          sweepAfterId: checkpoint.roomId, limit: ROOM_SWEEP_PAGE_SIZE, abortSignal,
        });
        for (const room of rooms) {
          checkDeadline();
          const slow = slowRooms.get(room.sessionId);
          if (slow?.retryAtMs > nowMs) {
            checkpoint.roomId = room.sessionId;
            // Known base retries don't depend on the page or batch operation in cooldown.
            if (room.dueSweep?.trackedDueIds?.length) {
              const { dueCandidates } = await collectDuePriorityCandidates({
                store, room, nowMs, maxDiscoveryPages: 0, abortSignal, checkDeadline, onError: recordIsolatedError,
                discoveryDeadlineAtMs: sliceDeadline(ROOM_SWEEP_DISCOVERY_MS),
              });
              const retries = dueCandidates.filter(({ meta }) => isDueVerificationRetry(meta));
              dueDiscovered += retries.length;
              for (const { order } of retries.slice(0, reservedDueCapacity)) {
                checkDeadline();
                dueProcessed += 1;
                await reconcileOrder(room, order);
                if (checkpoint.followups.length >= ROOM_SWEEP_MAX_FOLLOWUPS) await flushCheckpointedFollowups();
              }
            }
            continue;
          }
          checkpoint.roomId = room.sessionId;
          if (room.kind === 'room' || (room.isSuperMaster && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(room.sessionRole))) {
            checkpoint.stage = 'batch';
            checkpoint.afterOrderId = slow?.afterOrderId || '';
            checkpoint.handoff = slow ? slow.handoff : beginHandoffPage(room, nowMs);
            await scanRoom(room);
          } else {
            swept += 1;
            slowRooms.delete(room.sessionId);
          }
        }
        if (rooms.length < ROOM_SWEEP_PAGE_SIZE) checkpoint.stage = 'followups';
      }
      await flushPostMerge();
      if (checkpoint.followups.length > 0) await flushCheckpointedFollowups();
    } catch (error) {
      if (!stopped()) throw error;
      interrupted = true;
      if (postMergeOrders.size && !checkpoint.postMergeRefs) {
        checkpoint.postMergeRefs = [...postMergeOrders.keys()].slice(0, 24).map((key) => JSON.parse(key));
      }
      if (checkpoint.stage === 'batch' || checkpoint.stage === 'orders') {
        const { roomId, stage, afterOrderId, handoff } = checkpoint;
        const prior = slowRooms.get(roomId);
        // Reaching a newly persisted summary intent is progress within the batch stage.
        const summaryTurnId = stage === 'batch' ? batchTurnId : '';
        const sameCursor = prior?.afterOrderId === afterOrderId && (prior.stage || 'orders') === stage
          && (prior.summaryTurnId || '') === summaryTurnId;
        const timeouts = sameCursor ? prior.timeouts + 1 : 1;
        const retryAtMs = timeouts < 2 ? 0
          : Date.now() + Math.min(WORK_ORDER_RECONCILE_MAX_BACKOFF_MS, ROOM_SWEEP_INTERVAL_MS * (2 ** (timeouts - 1)));
        slowRooms.delete(roomId);
        slowRooms.set(roomId, { roomId, stage, afterOrderId, handoff, timeouts, retryAtMs, summaryTurnId });
        if (retryAtMs) {
          // Retain the slow page for a later pass, but advance the main keyset cursor.
          console.warn('[room.reconciler] Backing off a slow room scan.', redact(roomId, 100), timeouts);
          checkpoint.stage = 'rooms';
          checkpoint.afterOrderId = '';
          checkpoint.handoff = null;
        }
      }
      nextCursor = checkpoint;
    }
    const slowRoomRefs = Array.from(slowRooms.values()).slice(-ROOM_SWEEP_MAX_SLOW_ROOMS);
    const activeFollowupBackoffs = Array.from(followupBackoffs).filter(([, entry]) => entry.retryAtMs > nowMs)
      .slice(-ROOM_SWEEP_MAX_SLOW_ROOMS);
    if (nextCursor || slowRoomRefs.length || activeFollowupBackoffs.length) {
      nextCursor = { ...nextCursor, slowRooms: slowRoomRefs, followupBackoffs: activeFollowupBackoffs };
    }
    return {
      cursor: nextCursor,
      interrupted,
      swept,
      triggered,
      workOrdersTimedOut: workOrdersReconciled,
      workOrdersReconciled,
      workOrderErrors,
      workOrdersSkipped,
      dueDiscovered,
      dueProcessed,
      inconclusiveUpdated,
      slaRecoveriesCreated,
      compensationsExecuted,
      stateCounts,
    };
  }

  async function runRoomBatchSweepTick(store = getStore(), nowMs = Date.now(), { deadlineAtMs } = {}) {
    const previous = roomSweepState.get(store);
    if (previous?.running || previous?.nextAt > nowMs) return;
    const leaseUntil = nowMs + ROOM_SWEEP_LEASE_MS;
    const scanDeadline = Math.min(deadlineAtMs ?? Infinity, leaseUntil - ROOM_SWEEP_CHECKPOINT_MS);
    if (Date.now() >= scanDeadline) return;
    const state = { running: true, nextAt: nowMs };
    roomSweepState.set(store, state);
    try {
      const claim = await withRoomSweepDeadline(scanDeadline, () => store.claimRoomBatchSweep(nowMs, leaseUntil));
      if (!claim) return;
      const { watchBatchAfter: priorWatchBatchAfter, ...roomCursor } = claim.cursor || {};
      let cursor = claim.cursor ? roomCursor : null;
      let watchBatchAfter = priorWatchBatchAfter || '';
      state.nextAt = nowMs + ROOM_SWEEP_INTERVAL_MS;
      try {
        if (typeof store.listActiveWatchBatchSessions === 'function') {
          const watchDeadline = Math.min(scanDeadline, Date.now() + 1200);
          try {
            watchBatchAfter = await withRoomSweepDeadline(watchDeadline, () => sweepWatchBatches(store, {
              afterId: watchBatchAfter, nowMs, loadNodeAndHostMaps, dispatch: dispatchTurnStartReliably,
            }));
          } catch (error) {
            if (Date.now() < watchDeadline) console.warn('[watch-batch] sweep failed:', error.message);
          }
        }
        const sweep = await reconcileAllExpiredRoomBatches(store, nowMs, { deadlineAtMs: scanDeadline, cursor });
        cursor = sweep.cursor;
        if (sweep.interrupted) state.nextAt = Date.now();
      } finally {
        const checkpointDeadline = Math.min(scanDeadline + ROOM_SWEEP_CHECKPOINT_MS, leaseUntil);
        const saved = await withRoomSweepDeadline(checkpointDeadline,
          () => store.finishRoomBatchSweep(leaseUntil, state.nextAt, watchBatchAfter ? { ...cursor, watchBatchAfter } : cursor));
        if (!saved) console.warn('[room.reconciler] Sweep lease lost before saving checkpoint.');
      }
    } finally {
      state.running = false;
    }
  }

  return {
    pickRandomLeadHost,
    selectFallbackLeadHost,
    dispatchLeadSummaryTurn,
    resolveLeadSummaryTimeoutMs,
    getLeadSummaryDeadlineMs,
    reconcileRoomBatchTimeout,
    reconcileAllExpiredRoomBatches,
    runRoomBatchSweepTick,
  };
}

const verifierRecoveryCursors = new WeakMap();

async function rescheduleWaitingVerifications(store, nowMs, { deadlineAtMs, trigger }) {
  // Resume a bounded heartbeat scan where it yielded; the periodic sweep also covers missed edges.
  const cursor = verifierRecoveryCursors.get(store) || { afterRoom: '', roomId: '', afterOrder: '' };
  verifierRecoveryCursors.set(store, cursor);
  return withRoomSweepDeadline(deadlineAtMs, async (abortSignal) => {
    let remaining = 6;
    for (;;) {
      abortSignal?.throwIfAborted();
      const afterRoom = cursor.afterRoom;
      const rooms = await store.listSessionsForMember('', true, {
        sweepAfterId: afterRoom, limit: 32, abortSignal,
      });
      for (const room of rooms) {
        if (room.sessionId <= cursor.afterRoom) continue;
        if (cursor.roomId !== room.sessionId) {
          cursor.roomId = room.sessionId;
          cursor.afterOrder = '';
        }
        if ((room.kind === 'room' && !room.archivedAt)
          || (isVerifierRecoveryOwner(room) && (!room.archivedAt || room.nextSessionId))) {
          for (;;) {
            abortSignal?.throwIfAborted();
            const page = await listWorkOrdersPageIsolated(store, room.sessionId, 20, {
              sweepAfterId: cursor.afterOrder, abortSignal,
              onError: ({ roomId, stage }) => console.warn('[verifier-recovery] Ledger read failed.', roomId, stage),
            });
            if (page.lastId <= cursor.afterOrder) break;
            for (const order of page.orders) {
              if (order.workOrderId <= cursor.afterOrder) continue;
              cursor.afterOrder = order.workOrderId;
              if (!canRescheduleVerifier(order, nowMs, true)) continue;
              abortSignal?.throwIfAborted();
              try {
                await trigger(store, room.sessionId, order, { nowMs, hostRecovery: true });
              } catch {
                abortSignal?.throwIfAborted();
                console.warn('[verifier-recovery] Work order could not be rescheduled.', order.workOrderId);
              }
              if (--remaining === 0) return;
            }
            cursor.afterOrder = page.lastId;
            if (!page.hasMore) break;
          }
        }
        cursor.afterRoom = room.sessionId;
      }
      if (rooms.length < 32 || cursor.afterRoom === afterRoom) {
        verifierRecoveryCursors.delete(store);
        return;
      }
    }
  });
}

module.exports = {
  MAX_LEAD_SUMMARY_FAILOVERS,
  WORK_ORDER_RECONCILE_MAX_FAILURES,
  WORK_ORDER_RECONCILE_BACKOFF_BASE_MS,
  WORK_ORDER_RECONCILE_MAX_BACKOFF_MS,
  roomSummaryTurnId,
  resolveLeadSummaryTimeoutMs,
  getLeadSummaryDeadlineMs,
  createRoomBatchReconciler,
  rescheduleWaitingVerifications,
};
