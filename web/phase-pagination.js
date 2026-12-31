(() => {
  'use strict';

  const MAX_EMPTY_PHASE_HOPS = 4;
  // Pure Relay sessions store zero cloud messages, so only their local journalBytes can be checked client-side.
  const RELAY_ONLY_JOURNAL_WARNING_BYTES = 250 * 1024 * 1024;
  const DEFAULT_DISPLAY_THRESHOLDS = Object.freeze({
    journalWarningBytes: RELAY_ONLY_JOURNAL_WARNING_BYTES,
    ttftWarningMs: 45 * 1000,
    compactionThresholdRatio: 0.8,
    messageWarningCount: 400,
  });

  function cleanId(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function supportsCrossPhasePagination(activeSession, { isProjectLead, isArchivedChatPhase } = {}) {
    if (!activeSession || typeof activeSession !== 'object') return false;
    if (typeof isArchivedChatPhase === 'function' && isArchivedChatPhase(activeSession)) return false;
    if (activeSession.isSuperMaster || (typeof isProjectLead === 'function' && isProjectLead(activeSession))) return true;
    return activeSession.kind !== 'room' && Boolean(cleanId(activeSession.previousSessionId));
  }

  function formatJournalSizeMb(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '0';
    const mb = num / (1024 * 1024);
    return mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1).replace(/\.0$/, '');
  }

  function finiteNonNeg(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }

  function normalizeDisplayThresholds(rawThresholds) {
    const t = rawThresholds && typeof rawThresholds === 'object' ? rawThresholds : null;
    const pos = (v, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return {
      journalWarningBytes: pos(t?.journalWarningBytes, DEFAULT_DISPLAY_THRESHOLDS.journalWarningBytes),
      ttftWarningMs: pos(t?.ttftWarningMs, DEFAULT_DISPLAY_THRESHOLDS.ttftWarningMs),
      compactionThresholdRatio: pos(t?.compactionThresholdRatio, DEFAULT_DISPLAY_THRESHOLDS.compactionThresholdRatio),
      messageWarningCount: pos(t?.messageWarningCount, DEFAULT_DISPLAY_THRESHOLDS.messageWarningCount),
    };
  }

  function getRolloverWarningReason(session, {
    recommendation = null,
    isRoom = false,
    isArchived = false,
    isReadonly = false,
    isRelayOnly = false,
    dismissedBySession = null,
  } = {}) {
    if (!session || typeof session !== 'object' || !session.sessionId) return null;
    if (isRoom || isArchived || isReadonly) return null;
    if (dismissedBySession && dismissedBySession.get(session.sessionId) === true) return null;

    const serverRec = recommendation && typeof recommendation === 'object' && recommendation.recommended === true
      ? recommendation
      : null;

    if (!serverRec) {
      // Cloud-persisted sessions strictly follow the backend SSOT (rolloverRecommendation).
      // Only Pure Relay sessions (zero cloud storage) fall back to local journalBytes from WS history sync.
      if (isRelayOnly || session.relayOnly === true) {
        const bytes = finiteNonNeg(session.journalBytes);
        if (bytes !== null && bytes >= RELAY_ONLY_JOURNAL_WARNING_BYTES) {
          return {
            profile: 'direct',
            reason: 'journal_size',
            overJournal: true,
            overTtft: false,
            overCompaction: false,
            overMessages: false,
            mb: formatJournalSizeMb(bytes),
            ttftSlowCount: 0,
            ttftWindow: 0,
            maxTtftSec: 0,
            compactionPct: 0,
            messageCount: 0,
            canStartNewSession: true,
            thresholds: normalizeDisplayThresholds(null),
          };
        }
      }
      return null;
    }

    const thresholds = normalizeDisplayThresholds(serverRec.thresholds);
    const overJournal = Boolean(serverRec.overJournal);
    const overTtft = Boolean(serverRec.overTtft);
    const overCompaction = Boolean(serverRec.overCompaction || serverRec.compaction?.shouldCompact);
    const overMessages = Boolean(serverRec.overMessages);
    if (!overJournal && !overTtft && !overCompaction && !overMessages) return null;

    const bytes = finiteNonNeg(serverRec.journalBytes) ?? finiteNonNeg(session.journalBytes);
    const compactionPct = (() => {
      if (!overCompaction) return 0;
      const directPct = finiteNonNeg(serverRec.compactionPct);
      if (directPct !== null && directPct > 0) return Math.min(100, Math.round(directPct));
      const effTokens = finiteNonNeg(serverRec.compaction?.effectiveTokens);
      const cw = finiteNonNeg(session.compactionState?.contextWindow);
      if (effTokens !== null && cw && cw > 0) return Math.min(100, Math.round((effTokens / cw) * 100));
      return Math.round(thresholds.compactionThresholdRatio * 100);
    })();
    const reasonCode = String(serverRec.reason || '').trim() || (
      overJournal && overTtft
        ? 'journal_and_ttft'
        : (overJournal
          ? 'journal_size'
          : (overTtft
            ? 'slow_ttft'
            : (overCompaction ? 'compaction_pressure' : 'message_count')))
    );
    return {
      profile: String(serverRec.profile || 'direct').trim() || 'direct',
      sessionKind: String(serverRec.sessionKind || '').trim(),
      reason: reasonCode,
      overJournal,
      overTtft,
      overCompaction,
      overMessages,
      mb: overJournal ? formatJournalSizeMb(bytes && bytes > 0 ? bytes : thresholds.journalWarningBytes) : '',
      ttftSlowCount: finiteNonNeg(serverRec.ttftSlowCount) ?? 0,
      ttftWindow: finiteNonNeg(serverRec.ttftWindow) ?? 0,
      maxTtftSec: finiteNonNeg(serverRec.maxTtftSec) ?? 0,
      compactionPct,
      messageCount: finiteNonNeg(serverRec.messageCount) ?? finiteNonNeg(session.messageCount) ?? 0,
      ...(typeof serverRec.canStartNewSession === 'boolean' ? { canStartNewSession: serverRec.canStartNewSession } : {}),
      thresholds,
    };
  }

  function shouldShowJournalWarning(session, opts = {}) {
    return Boolean(getRolloverWarningReason(session, opts));
  }

  function renderJournalSizeBanner(container, session, {
    recommendation = null,
    isRoom = false,
    isArchived = false,
    isReadonly = false,
    isRelayOnly = false,
    canStartNewSession = false,
    pending = false,
    dismissedBySession = null,
    onStartNewPhase = null,
    onStartNewSession = null,
    onDismiss = null,
  } = {}) {
    if (!container) return false;
    const reason = getRolloverWarningReason(session, { recommendation, isRoom, isArchived, isReadonly, isRelayOnly, dismissedBySession });
    if (!reason) {
      container.classList.add('hidden');
      container.replaceChildren();
      return false;
    }
    const allowNewSession = Boolean(canStartNewSession && reason.canStartNewSession !== false);
    const key = `${session.sessionId}:${reason.profile}:${reason.reason}:${reason.mb}:${reason.ttftSlowCount}/${reason.ttftWindow}:${reason.maxTtftSec}:${reason.compactionPct}:${reason.messageCount}:${allowNewSession ? 1 : 0}:${pending ? 1 : 0}`;
    if (container.dataset.journalBannerKey === key && !container.classList.contains('hidden')) return true;
    container.dataset.journalBannerKey = key;
    container.replaceChildren();

    const text = document.createElement('span');
    text.className = 'journal-size-banner-text';
    const actionHint = allowNewSession ? '建议开启新阶段或新建会话' : '建议开启新阶段';
    const thresholdMb = formatJournalSizeMb(reason.thresholds.journalWarningBytes);
    const thresholdTtftSec = Math.round(reason.thresholds.ttftWarningMs / 1000);
    const thresholdMessages = Math.round(reason.thresholds.messageWarningCount);
    if (reason.overJournal && reason.overTtft) {
      text.textContent = `会话日志已达 ${reason.mb} MB 且最近 ${reason.ttftWindow} 轮中有 ${reason.ttftSlowCount} 轮首字耗时超 ${thresholdTtftSec}s（最高 ${reason.maxTtftSec}s），${actionHint}以恢复流畅。`;
    } else if (reason.overJournal) {
      text.textContent = `会话日志已达 ${reason.mb} MB（超过 ${thresholdMb} MB），${actionHint}以保持流畅。`;
    } else if (reason.overTtft) {
      text.textContent = `最近 ${reason.ttftWindow} 轮中有 ${reason.ttftSlowCount} 轮首字耗时超 ${thresholdTtftSec}s（最高 ${reason.maxTtftSec}s），${actionHint}以恢复流畅。`;
    } else if (reason.overCompaction) {
      text.textContent = `当前阶段上下文占用已达 ${reason.compactionPct}%，${actionHint}以避免上下文挤压与变慢。`;
    } else {
      text.textContent = `当前阶段消息已达 ${reason.messageCount} 条（超过 ${thresholdMessages} 条），${actionHint}以保持响应流畅。`;
    }
    container.appendChild(text);

    const actions = document.createElement('div');
    actions.className = 'journal-size-banner-actions';

    if (typeof onStartNewPhase === 'function') {
      const phaseBtn = document.createElement('button');
      phaseBtn.type = 'button';
      phaseBtn.className = 'btn-primary journal-size-action-btn';
      phaseBtn.dataset.journalAction = 'new-phase';
      phaseBtn.textContent = pending ? '正在开启…' : '开启新阶段';
      phaseBtn.disabled = Boolean(pending);
      phaseBtn.addEventListener('click', () => onStartNewPhase(session, reason));
      actions.appendChild(phaseBtn);
    }

    if (allowNewSession && typeof onStartNewSession === 'function') {
      const newBtn = document.createElement('button');
      newBtn.type = 'button';
      newBtn.className = 'btn-secondary journal-size-action-btn';
      newBtn.dataset.journalAction = 'new-session';
      newBtn.textContent = '新建会话';
      newBtn.disabled = Boolean(pending);
      newBtn.addEventListener('click', () => onStartNewSession(session));
      actions.appendChild(newBtn);
    }

    if (typeof onDismiss === 'function') {
      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'btn-ghost journal-size-dismiss-btn';
      dismissBtn.dataset.journalAction = 'dismiss';
      dismissBtn.textContent = '暂不提示';
      dismissBtn.addEventListener('click', () => onDismiss(session));
      actions.appendChild(dismissBtn);
    }

    container.appendChild(actions);
    container.classList.remove('hidden');
    return true;
  }

  function findPhaseSession(sessionId, { activeSession, sessions = [], phaseSessions } = {}) {
    const id = cleanId(sessionId);
    if (!id) return null;
    if (phaseSessions && phaseSessions instanceof Map && phaseSessions.has(id)) {
      return phaseSessions.get(id);
    }
    if (activeSession?.sessionId === id) return activeSession;
    return (Array.isArray(sessions) ? sessions : []).find((s) => s && s.sessionId === id) || null;
  }

  function resolvePreviousPhaseId(currentPhaseId, {
    activeSession,
    sessions = [],
    messages = [],
    paging = null,
    isProjectLead,
    isArchivedChatPhase,
    projectPhaseInView,
  } = {}) {
    if (!supportsCrossPhasePagination(activeSession, { isProjectLead, isArchivedChatPhase })) return '';
    const curId = cleanId(currentPhaseId) || cleanId(activeSession.sessionId);
    if (!curId) return '';
    const visited = paging?.loadedPhaseIds instanceof Set ? paging.loadedPhaseIds : new Set();
    const curSession = findPhaseSession(curId, {
      activeSession,
      sessions,
      phaseSessions: paging?.phaseSessions,
    });
    let candidate = cleanId(curSession?.previousSessionId);
    if (!candidate && Array.isArray(messages)) {
      for (const m of messages) {
        if (!m || m.role !== 'system' || !m.resetMeta) continue;
        const owner = cleanId(m._phaseSessionId) || cleanId(activeSession.sessionId);
        if (owner !== curId) continue;
        const prev = cleanId(m.resetMeta.previousSessionId);
        if (prev) {
          candidate = prev;
          break;
        }
      }
    }
    if (!candidate || candidate === curId || candidate === activeSession.sessionId || visited.has(candidate)) {
      return '';
    }
    if (typeof isProjectLead === 'function' && isProjectLead(activeSession)
      && typeof projectPhaseInView === 'function' && !projectPhaseInView(activeSession, candidate)) {
      return '';
    }
    return candidate;
  }

  function tagPhaseMessages(messages, sessionId, phaseOrder = 0) {
    const list = Array.isArray(messages) ? messages : [];
    if (!phaseOrder) return list;
    return list.map((msg) => (msg && typeof msg === 'object'
      ? {
        ...msg,
        _phaseOrder: phaseOrder,
        _phaseSessionId: sessionId,
        sessionId: msg.sessionId || sessionId,
      }
      : msg));
  }

  function getEarlierPagePlan(paging, ctx) {
    if (!paging || typeof paging !== 'object') {
      return { canLoad: false, isCrossPhase: false, targetSessionId: '', beforeCursor: null, label: '' };
    }
    const activeId = cleanId(ctx?.activeSessionId || ctx?.activeSession?.sessionId);
    if (!activeId) {
      return { canLoad: false, isCrossPhase: false, targetSessionId: '', beforeCursor: null, label: '' };
    }
    const cursorSessionId = cleanId(paging.cursorSessionId) || activeId;
    if (paging.hasMore && paging.nextBeforeCursor) {
      return {
        canLoad: true,
        isCrossPhase: false,
        targetSessionId: cursorSessionId,
        beforeCursor: paging.nextBeforeCursor,
        label: '加载更早消息',
      };
    }
    const prevPhaseId = resolvePreviousPhaseId(cursorSessionId, { ...ctx, paging });
    if (prevPhaseId) {
      return {
        canLoad: true,
        isCrossPhase: true,
        targetSessionId: prevPhaseId,
        beforeCursor: null,
        label: '加载上一阶段消息',
      };
    }
    return { canLoad: false, isCrossPhase: false, targetSessionId: '', beforeCursor: null, label: '' };
  }

  async function fetchEarlierPage(paging, ctx, api) {
    const plan = getEarlierPagePlan(paging, ctx);
    if (!plan.canLoad) return null;

    if (!plan.isCrossPhase) {
      const data = await api(
        `/api/sessions/${encodeURIComponent(plan.targetSessionId)}/messages?limit=60&before=${encodeURIComponent(plan.beforeCursor)}`,
      );
      const order = Number(paging.phaseOrder || 0);
      return {
        sessionId: plan.targetSessionId,
        phaseOrder: order,
        isCrossPhase: false,
        session: data?.session || null,
        messages: tagPhaseMessages(data?.messages, plan.targetSessionId, order),
        hasMore: Boolean(data?.hasMore),
        nextBeforeCursor: data?.nextBeforeCursor || null,
        visitedIds: [],
      };
    }

    const visitedIds = [];
    const fetchedSessions = new Map(paging.phaseSessions instanceof Map ? paging.phaseSessions : []);
    const localVisited = new Set(paging.loadedPhaseIds instanceof Set ? paging.loadedPhaseIds : []);
    let targetId = plan.targetSessionId;
    let nextOrder = Number(paging.phaseOrder || 0);

    for (let hop = 0; hop < MAX_EMPTY_PHASE_HOPS && targetId; hop += 1) {
      nextOrder -= 1;
      localVisited.add(targetId);
      visitedIds.push(targetId);
      const data = await api(`/api/sessions/${encodeURIComponent(targetId)}/messages?limit=60`);
      if (data?.session?.sessionId) fetchedSessions.set(data.session.sessionId, data.session);
      const tagged = tagPhaseMessages(data?.messages, targetId, nextOrder);
      if (tagged.length > 0 || data?.hasMore) {
        return {
          sessionId: targetId,
          phaseOrder: nextOrder,
          isCrossPhase: true,
          session: data?.session || null,
          messages: tagged,
          hasMore: Boolean(data?.hasMore),
          nextBeforeCursor: data?.nextBeforeCursor || null,
          visitedIds,
          fetchedSessions,
        };
      }
      targetId = resolvePreviousPhaseId(targetId, {
        ...ctx,
        paging: { ...paging, loadedPhaseIds: localVisited, phaseSessions: fetchedSessions },
      });
    }

    return {
      sessionId: visitedIds.at(-1) || plan.targetSessionId,
      phaseOrder: nextOrder,
      isCrossPhase: true,
      session: null,
      messages: [],
      hasMore: false,
      nextBeforeCursor: null,
      visitedIds,
      fetchedSessions,
    };
  }

  function applyEarlierPageResult(paging, result) {
    if (!paging || !result) return;
    if (result.isCrossPhase) {
      paging.cursorSessionId = result.sessionId;
      paging.phaseOrder = result.phaseOrder;
      if (!(paging.loadedPhaseIds instanceof Set)) paging.loadedPhaseIds = new Set();
      for (const id of result.visitedIds || []) paging.loadedPhaseIds.add(id);
      if (!(paging.phaseSessions instanceof Map)) paging.phaseSessions = new Map();
      if (result.fetchedSessions instanceof Map) {
        for (const [k, v] of result.fetchedSessions.entries()) paging.phaseSessions.set(k, v);
      }
    }
    paging.hasMore = Boolean(result.hasMore);
    paging.nextBeforeCursor = result.nextBeforeCursor || null;
    paging.viewingOlder = true;
  }

  function samePhaseScope(a, b) {
    return (a?._phaseSessionId || '') === (b?._phaseSessionId || '');
  }

  function comparePhaseOrder(a, b) {
    return Number(a?._phaseOrder || 0) - Number(b?._phaseOrder || 0);
  }

  function resolveCurrentPhaseId(session, sessions, {
    isProjectLead,
    isArchivedChatPhase,
    sameProjectPhaseScope,
    getCurrentSuperMasterSession,
  } = {}) {
    if (!session) return '';
    if (typeof isProjectLead === 'function' && isProjectLead(session)) {
      return (Array.isArray(sessions) ? sessions : []).find(
        (candidate) => !isArchivedChatPhase(candidate) && sameProjectPhaseScope(session, candidate),
      )?.sessionId || '';
    }
    if (session.isSuperMaster) {
      return (typeof getCurrentSuperMasterSession === 'function' ? getCurrentSuperMasterSession()?.sessionId : '') || '';
    }
    const list = Array.isArray(sessions) ? sessions : [];
    const byId = new Map(list.filter((s) => s && s.sessionId).map((s) => [s.sessionId, s]));
    const visited = new Set([session.sessionId]);
    let cursor = session;
    while (cursor) {
      const nextId = cleanId(cursor.nextSessionId || cursor.rolloverTargetId);
      if (!nextId || visited.has(nextId)) break;
      visited.add(nextId);
      const next = byId.get(nextId);
      if (!next) return nextId;
      if (typeof isArchivedChatPhase === 'function' ? !isArchivedChatPhase(next) : !next.archivedAt) return next.sessionId;
      cursor = next;
    }
    const rootId = cleanId(session.phaseRootSessionId || session.sessionId);
    if (rootId) {
      const active = list.find((s) => s && s.sessionId !== session.sessionId
        && (s.phaseRootSessionId === rootId || s.previousSessionId === session.sessionId)
        && (typeof isArchivedChatPhase === 'function' ? !isArchivedChatPhase(s) : !s.archivedAt));
      if (active) return active.sessionId;
    }
    return '';
  }

  function createJournalBannerController(deps) {
    let directPending = false;
    const dismissed = new Map();
    const recommendations = new Map();
    const sync = () => {
      const active = deps.getActiveSession();
      const isWorkOrderExec = Boolean(active && deps.isWorkOrderExecutionSession(active));
      const isDirect = Boolean(active && !deps.isRoomSession(active) && !active.isSuperMaster && !deps.isProjectLead(active) && !isWorkOrderExec);
      renderJournalSizeBanner(deps.getContainer(), active, {
        recommendation: active ? (recommendations.get(active.sessionId) || null) : null,
        isRoom: deps.isRoomSession(active),
        isArchived: deps.isArchivedChatPhase(active),
        isReadonly: deps.isReadonlyWatchSession(active) || isWorkOrderExec,
        isRelayOnly: typeof deps.isRelayOnlySession === 'function' ? Boolean(deps.isRelayOnlySession(active)) : Boolean(active?.relayOnly),
        canStartNewSession: isDirect,
        pending: directPending || deps.isRolloverBusy(),
        dismissedBySession: dismissed,
        onStartNewPhase: (session, warningReason) => {
          if (session.isSuperMaster) return deps.rolloverSuperMaster();
          if (deps.isProjectLead(session)) return deps.rolloverProjectLead(session);
          return rolloverDirect(session, warningReason?.reason || 'journal_size');
        },
        onStartNewSession: (session) => startFreshDirect(session),
        onDismiss: (session) => { dismissed.set(session.sessionId, true); sync(); },
      });
    };
    const rolloverDirect = async (active = deps.getActiveSession(), reason = 'journal_size') => {
      if (!active || directPending || deps.isRoomSession(active) || active.isSuperMaster || deps.isProjectLead(active) || deps.isArchivedChatPhase(active) || deps.isWorkOrderExecutionSession(active)) return;
      directPending = true;
      sync();
      try {
        const data = await deps.api(`/api/sessions/${encodeURIComponent(active.sessionId)}/rollover`, {
          method: 'POST', body: JSON.stringify({ reason }),
        });
        recommendations.delete(active.sessionId);
        deps.rememberTransition(data.session, data.previousSession);
        deps.carryDraft(data.session.sessionId);
        await deps.loadSessions();
        await deps.selectSession(data.session.sessionId);
        deps.notify('新阶段', data.notice || '已开启新阶段，向上翻页可回看上一阶段消息。', 4000);
      } catch (error) {
        deps.notifyError('开启新阶段失败', error);
      } finally {
        directPending = false;
        sync();
      }
    };
    const startFreshDirect = async (active = deps.getActiveSession()) => {
      if (!active || deps.isRoomSession(active) || active.isSuperMaster || deps.isProjectLead(active)) return;
      try {
        const modelPref = globalThis.CloudAgentSelectors
          ? globalThis.CloudAgentSelectors.readSessionModelPreference(active)
          : { mode: active.preferredModel ? 'pinned' : 'unset', id: active.preferredModel || '' };
        const initialModelValue = modelPref.mode === 'automatic'
          ? { mode: 'automatic' }
          : (modelPref.mode === 'pinned' ? { mode: 'pinned', id: modelPref.id } : null);
        const data = await deps.api('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            hostId: active.hostId,
            workspaceId: active.workspaceId || '',
            workspaceTitle: active.workspaceTitle || '',
            workspacePath: active.workspacePath || '',
            ...(initialModelValue ? { chatPreferences: { model: { expectedRevision: 0, value: initialModelValue } } } : {}),
          }),
        });
        if (data?.session?.sessionId) {
          await deps.loadSessions();
          await deps.selectSession(data.session.sessionId);
        }
      } catch (error) {
        deps.notifyError('新建会话失败', error);
      }
    };
    const acceptHistoryBytes = (session, bytes) => {
      const n = Number(bytes);
      if (Number.isFinite(n) && n >= 0 && session) {
        session.journalBytes = Math.floor(n);
        sync();
      }
    };
    const acceptRecommendation = (sessionId, rec, existing = null, incoming = null) => {
      if (existing && incoming) {
        if (Number.isFinite(Number(incoming.journalBytes))) existing.journalBytes = Number(incoming.journalBytes);
        if (Number.isFinite(Number(incoming.messageCount))) existing.messageCount = Number(incoming.messageCount);
        if (incoming.phaseProfile !== undefined) existing.phaseProfile = incoming.phaseProfile;
        if (incoming.compactionState !== undefined) existing.compactionState = incoming.compactionState;
      }
      const sid = cleanId(sessionId);
      if (!sid) return;
      if (rec && typeof rec === 'object' && rec.recommended === true) recommendations.set(sid, rec);
      else recommendations.delete(sid);
      sync();
    };
    return { sync, rolloverDirect, startFreshDirect, acceptHistoryBytes, acceptRecommendation };
  }

  const api = Object.freeze({
    RELAY_ONLY_JOURNAL_WARNING_BYTES,
    formatJournalSizeMb,
    getRolloverWarningReason,
    shouldShowJournalWarning,
    renderJournalSizeBanner,
    resolveCurrentPhaseId,
    createJournalBannerController,
    supportsCrossPhasePagination,
    resolvePreviousPhaseId,
    tagPhaseMessages,
    getEarlierPagePlan,
    fetchEarlierPage,
    applyEarlierPageResult,
    samePhaseScope,
    comparePhaseOrder,
  });

  if (typeof window !== 'undefined') window.HubPhasePagination = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
