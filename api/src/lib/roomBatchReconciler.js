'use strict';

const crypto = require('node:crypto');
const { reconcileMissedHandoffs } = require('./missedHandoffs');
const { compareHostCapacity, isHostExecutionHealthy } = require('./hostCapacity');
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
const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE, LEAD_TRIAGE_INCOMPLETE, hasLeadTriageHandbackIntent,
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
const FOLLOWUP_SWEEP_PAGE_SIZE = 32;

function hasUndisposedWake(order) {
  const hook = order?.followupHook;
  return !order?.stoppedAt && order?.verificationStatus !== 'stopped'
    && (['enqueued', 'received'].includes(hook?.status) || (hook?.status === 'wake_pending' && hook.wakePrepare));
}

function pageUndisposedWakes(cursors, roomId, orders, nowMs) {
  if (!orders.length) {
    cursors.delete(roomId);
    return orders;
  }
  const cursor = cursors.get(roomId);
  if (cursor?.nextAt > nowMs) return [];
  if (orders.length <= FOLLOWUP_SWEEP_PAGE_SIZE) {
    cursors.delete(roomId);
    return orders;
  }
  orders.sort((a, b) => a.workOrderId.localeCompare(b.workOrderId));
  const previous = cursor?.afterId ? orders.filter(({ workOrderId }) =>
    workOrderId.localeCompare(cursor.afterId) > 0 && workOrderId.localeCompare(cursor.upperId) <= 0) : [];
  const cycle = previous.length ? previous : orders;
  const upperId = previous.length ? cursor.upperId : orders.at(-1).workOrderId;
  const page = cycle.slice(0, FOLLOWUP_SWEEP_PAGE_SIZE);
  cursors.set(roomId, { nextAt: nowMs + 60_000, afterId: cycle.length > page.length ? page.at(-1).workOrderId : '', upperId });
  return page;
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
  triggerSuperMasterWorkOrderVerification,
  returnVerifierRework,
  wakeTriage,
  reconcileFollowup,
  flushFollowupBatches,
  detectMissedFollowups,
  roomTimelineListLimit = 500,
}) {
  const followupSweepCursors = new Map();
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

    const perm = canMemberDispatchHost(initiator, primaryLeadInfo.hostId, primaryLeadInfo, nodeMap);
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

    if (!perm.allowed || !online || primaryLeadFailed) {
      fallbackReason = !perm.allowed
        ? perm.reason
        : (!online
          ? '主群主当前离线'
          : (primaryLeadTask.status === 'timed_out'
            ? '主群主首轮盲答超时'
            : `主群主首轮盲答失败（${primaryLeadTask.error || '执行出错'}）`));
      const fallbackLead = selectFallbackLeadHost({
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
        await store.mutateSession(sessionId, (latest) => {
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
            { batch: batchSummary, phase: 'done', leadSummarySkipped: reason },
            { sessionId, turnId: summaryTurnId, hostId: leadHostId },
          ),
        }).catch(() => {});
        return { dispatched: false, reason };
      }
    }

    const isFallbackLead = effectiveLeadHostId !== leadHostId;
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

    const summaryBackingHostId = effectiveLeadInfo.hostId || effectiveLeadHostId;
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

  async function reconcileRoomBatchTimeout(store, session, { hostMap = null, nodeMap = null, nowMs = Date.now() } = {}) {
    if (!session || session.kind !== 'room') return null;
    const chain = session.activeHopChain;
    if (!chain || chain.stopped || !chain.activeBatch) return null;
    const batch = chain.activeBatch;
    const timeoutMs = resolveBatchTimeoutMs();
    const summaryTimeoutMs = resolveLeadSummaryTimeoutMs(timeoutMs);

    // Branch A: Lead summary itself timed out -> first try autonomous failover to another online Agent
    // as the new Lead so agents remain in charge of orchestration/convergence; only fall back to `done`
    // when no other online candidate is available or failover cap is reached.
    if (batch.summaryTriggered) {
      if (chain.phase !== 'lead_summary') return null;
      const summaryDeadlineMs = getLeadSummaryDeadlineMs(chain, timeoutMs);
      if (!Number.isFinite(summaryDeadlineMs) || nowMs < summaryDeadlineMs) return null;

      const maps = (hostMap && nodeMap) ? { hostMap, nodeMap } : await loadNodeAndHostMaps(store);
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
        ? `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
        : '';

      const { session: updated, result } = await store.mutateSession(session.sessionId, (latest) => {
        const c = latest.activeHopChain;
        if (!c || c.stopped || c.phase !== 'lead_summary') return { abort: true };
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
              batchSnapshot: nextBatch,
              chain: nextChain,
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
        await dispatchLeadSummaryTurn({
          store,
          session: updated,
          summaryTurnId: result.nextSummaryTurnId,
          leadHostId: result.nextLeadHostId,
          batchSnapshot: result.batchSnapshot,
          chain: result.chain,
          hostMap: maps.hostMap,
          nodeMap: maps.nodeMap,
        });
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

    const { session: updated, result } = await store.mutateSession(session.sessionId, (latest) => {
      const c = latest.activeHopChain;
      if (!c || c.stopped || !c.activeBatch || c.activeBatch.summaryTriggered) {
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
        if (task && task.status === 'pending') {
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

      const leadId = sanitizeId(c.leadHostId || latest.leadHostId);
      const shouldSummarize = Boolean(leadId && (b.kind === 'worker_batch' || (b.kind === 'all_discussion' && c.autoSummarizeAll)));
      const summaryTurnId = shouldSummarize ? `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}` : '';
      const nextBatch = {
        ...b,
        tasks: nextTasks,
        summaryTriggered: true,
        ...(summaryTurnId ? { summaryTurnId, summaryDeadlineAt: new Date(nowMs + summaryTimeoutMs).toISOString() } : {}),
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
          triggerSummary: shouldSummarize ? { summaryTurnId, leadHostId: leadId, batchSnapshot: nextBatch, chain: nextChain } : null,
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
      const maps = (hostMap && nodeMap) ? { hostMap, nodeMap } : await loadNodeAndHostMaps(store);
      await dispatchLeadSummaryTurn({
        store,
        session: updated,
        summaryTurnId: result.triggerSummary.summaryTurnId,
        leadHostId: result.triggerSummary.leadHostId,
        batchSnapshot: result.triggerSummary.batchSnapshot,
        chain: result.triggerSummary.chain,
        hostMap: maps.hostMap,
        nodeMap: maps.nodeMap,
      });
    } else if (result.batchSnapshot) {
      await sendToGroup({
        group: sessionGroup(session.sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: summarizeBatchState(result.batchSnapshot), phase: 'done' },
          { sessionId: session.sessionId },
        ),
      }).catch(() => {});
    }
    return updated;
  }

  async function reconcileAllExpiredRoomBatches(store = getStore(), nowMs = Date.now()) {
    if (!store || typeof store.listSessionsForMember !== 'function') return { swept: 0, triggered: 0 };
    const allSessions = await store.listSessionsForMember('', true);
    const timeoutMs = resolveBatchTimeoutMs();
    const expired = allSessions.filter((s) => {
      if (!s || s.kind !== 'room') return false;
      const c = s.activeHopChain;
      if (!c || c.stopped || !c.activeBatch) return false;
      if (c.activeBatch.summaryTriggered) {
        if (c.phase !== 'lead_summary') return false;
        const sDeadlineMs = getLeadSummaryDeadlineMs(c, timeoutMs);
        return Number.isFinite(sDeadlineMs) && nowMs >= sDeadlineMs;
      }
      const dMs = c.activeBatch.deadlineAt ? Date.parse(c.activeBatch.deadlineAt) : NaN;
      return Number.isFinite(dMs) && nowMs >= dMs;
    });
    const rooms = allSessions.filter((s) => s && (s.kind === 'room'
      || (s.isSuperMaster && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(s.sessionRole))));
    const roomIds = new Set(rooms.map(({ sessionId }) => sessionId));
    for (const id of followupSweepCursors.keys()) {
      if (!roomIds.has(id)) followupSweepCursors.delete(id);
    }
    let hostMap = null;
    let nodeMap = null;
    let workOrdersReconciled = 0;
    const activeFollowupOrders = [];
    const followupRecoveryPage = [];
    const followupSweep = { outstanding: 0, scanned: 0, errors: 0, oldestUndisposedAgeMs: null };
    if (typeof store.listWorkOrders === 'function') {
      for (const room of rooms) {
        const wos = await store.listWorkOrders(room.sessionId, 200, { includeAll: true });
        const outstanding = wos.filter(hasUndisposedWake);
        followupSweep.outstanding += outstanding.length;
        for (const { followupHook: hook } of outstanding) {
          const since = Date.parse(hook.firstReceivedAt || hook.receivedAt || hook.enqueuedAt || hook.wakePrepare?.enqueuedAt || '');
          if (Number.isFinite(since)) {
            followupSweep.oldestUndisposedAgeMs = Math.max(followupSweep.oldestUndisposedAgeMs || 0, nowMs - since);
          }
        }
        followupRecoveryPage.push(...pageUndisposedWakes(followupSweepCursors, room.sessionId, outstanding, nowMs));
        try {
          await reconcileMissedHandoffs({ store, room, orders: wos, nowMs, loadNodeAndHostMaps, wakeTriage,
            resumePreparation: triggerSuperMasterWorkOrderVerification, send: sendToGroup });
        } catch (error) {
          console.warn('[handoff] Page deferred', error.name);
        }
        for (const wo of wos) {
          if (!wo || wo.stoppedAt || wo.verificationStatus === 'stopped') continue;
          if (!hostMap) {
            ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
          }
          let next = wo;
          if (wo.status === 'running') {
            try {
              next = await reconcileWorkOrderLiveness(store, room.sessionId, wo, nowMs, { hostMap });
            } catch (error) {
              console.warn('[work-order] Liveness reconciliation deferred.', wo.workOrderId, error.message);
              continue;
            }
          }
          const runFollowupReconcile = async (targetOrder) => {
            if (targetOrder?.followupHook && !hasUndisposedWake(targetOrder)
              && !['disposed', 'cancelled', 'blocked'].includes(targetOrder.followupHook.status)) {
              if (targetOrder.followupHook.wakeOnTerminal && typeof flushFollowupBatches === 'function') {
                activeFollowupOrders.push(targetOrder);
              } else if (typeof reconcileFollowup === 'function') {
                await reconcileFollowup(store, targetOrder, nowMs);
              }
            }
          };
          if (next && next.updatedAt !== wo.updatedAt) workOrdersReconciled += 1;
          if (next.triageState === LEAD_TRIAGE && next.verificationStatus === LEAD_TRIAGE) {
            await wakeTriage(store, next);
            continue;
          }
          if (next.verificationStatus === LEAD_TRIAGE_INCOMPLETE) {
            // Only retry handbacks recorded by this flow; legacy rows are scan-only.
            if (hasLeadTriageHandbackIntent(next) && next.triageParentHandbackLeaseUntil <= nowMs
              && (next.dispatchedBySuperMasterSessionId || next.ownerKind === 'super_master')) await wakeTriage(store, next);
            else await runFollowupReconcile(next);
            continue;
          }
          if (hasAutonomyExhaustionSignal(next)) {
            await triggerSuperMasterWorkOrderVerification(store, room.sessionId, next);
            continue;
          }
          if (next.dispatchedBySuperMasterSessionId) {
            if (isWorkOrderTimeout(next) && !next.supersededBy
              && ['', 'implementation', 'refactor'].includes(next.taskType || next.configSnapshot?.taskType || '')
              && next.configSnapshot?.executionMode !== 'readonly'
              && !(next.appends || []).some((append) => ['running', 'queued'].includes(append.status))) {
              await triggerSuperMasterWorkOrderVerification(store, room.sessionId, next);
              continue;
            }
            if (next.verificationAlertPending && next.verificationStatus === 'escalated') {
              await notifyVerificationEscalation(store, next, sendToGroup);
            }
            if (next.verificationReworkPending) {
              const member = loadMembers().find((m) => m.memberId === room.memberId);
              if (!member) throw new Error('Verification rework owner is unavailable.');
              await returnVerifierRework(store, next, {
                ok: true, actorType: 'host', member, hostId: next.verifierHostId,
                delegatedBySuperMaster: true, dispatchSource: 'lead_auto', requestedByHostId: next.verifierHostId,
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
          await runFollowupReconcile(next);
        }
      }
      if (activeFollowupOrders.length > 0) {
        if (typeof flushFollowupBatches === 'function') {
          await flushFollowupBatches(store, activeFollowupOrders, nowMs);
        }
        if (typeof detectMissedFollowups === 'function') {
          await detectMissedFollowups(store, activeFollowupOrders, nowMs);
        }
      }
      const batchPage = [];
      for (const order of followupRecoveryPage) {
        if (order.followupHook.wakeOnTerminal && typeof detectMissedFollowups === 'function') {
          batchPage.push(order);
        } else if (typeof reconcileFollowup === 'function') {
          try {
            await reconcileFollowup(store, order, nowMs);
            followupSweep.scanned += 1;
          } catch (error) {
            followupSweep.errors += 1;
            console.warn('[followup] Item deferred', error.name);
          }
        }
      }
      if (batchPage.length) {
        const { scanned, errors } = await detectMissedFollowups(store, batchPage, nowMs);
        followupSweep.scanned += scanned;
        followupSweep.errors += errors || 0;
      }
    }
    if (followupSweep.errors === 0) followupSweep.lastSuccessfulSweep = new Date(nowMs).toISOString();
    if (expired.length === 0) {
      return {
        swept: allSessions.length,
        triggered: 0,
        workOrdersTimedOut: workOrdersReconciled,
        workOrdersReconciled,
        followupSweep,
      };
    }
    if (!hostMap || !nodeMap) {
      ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
    }
    let triggered = 0;
    for (const s of expired) {
      const res = await reconcileRoomBatchTimeout(store, s, { hostMap, nodeMap, nowMs }).catch(() => null);
      if (res) triggered += 1;
    }
    return {
      swept: allSessions.length,
      triggered,
      workOrdersTimedOut: workOrdersReconciled,
      workOrdersReconciled,
      followupSweep,
    };
  }

  return {
    pickRandomLeadHost,
    selectFallbackLeadHost,
    dispatchLeadSummaryTurn,
    resolveLeadSummaryTimeoutMs,
    getLeadSummaryDeadlineMs,
    reconcileRoomBatchTimeout,
    reconcileAllExpiredRoomBatches,
  };
}

module.exports = {
  MAX_LEAD_SUMMARY_FAILOVERS,
  resolveLeadSummaryTimeoutMs,
  getLeadSummaryDeadlineMs,
  createRoomBatchReconciler,
};
