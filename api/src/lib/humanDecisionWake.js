'use strict';

const { canMemberAccessSession } = require('./auth');
const { PROJECT_COORDINATOR_ROLE, ROLES, ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { isRelayOnlyTarget } = require('./cloudAgentSanitizers');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { activeProjectForLead, isProjectCoordinator } = require('./projects');

const HARD_DENIAL_CODES = new Set([
  'DIRECT_PHASE_ARCHIVED',
  'SUPER_MASTER_ARCHIVED',
  'VERIFIER_READONLY_ARCHIVE',
  'PROJECT_SESSION_UNAVAILABLE',
]);

const READONLY_INTERNAL_ROLES = new Set([
  VERIFIER_ROLE,
  LEAD_TRIAGE_ROLE,
  ROUTED_FOLLOWUP_ROLE,
]);

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const REJECT_OPTION_EN_RE = /\b(?:reject|rejected|disapprove|disapproved|refuse|refused|veto|vetoed|withhold|deny|denied|cancel|cancelled|canceled|defer|deferred|postpone|postponed|delay|delayed|rework|revise|revised|fix|fixes|change|changes|hold|abort|aborted|no|not|never|cannot|cant|can't|dont|don't|wont|won't|shouldnt|shouldn't|without|skip|decline|declined|block|blocked|wait|later|pause|stop|close|closed|revert|back|pending|review)\b/i;
const REJECT_OPTION_ZH_RE = /(?:[不未勿别禁否]|拒绝|退回|暂缓|取消|驳回|等等|稍后|修改|重做|关闭|暂停|停止|放弃|打回|推迟|延迟|延后|再合并|后再|复核|重审)/;
const APPROVE_OPTION_EN_RE = /\b(?:approve|approved|merge|confirm|confirmed|accept|accepted|allow|allowed|ok|okay|yes|lgtm|ship|go|proceed)\b/i;
const APPROVE_OPTION_ZH_RE = /(?:批准|同意|确认|允许|通过|合并|放行)/;

function normalizeOptionTokens(raw) {
  return String(raw || '')
    .trim()
    .replace(/[\u2018\u2019\u2032`]/g, "'")
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.:/\\-]+/g, ' ');
}

function isL3ApprovalOption(chosenOption) {
  if (!chosenOption || typeof chosenOption !== 'object') return false;
  if (chosenOption.style === 'danger') return false;
  const rawId = String(chosenOption.id || '').trim();
  const rawLabel = String(chosenOption.label || '').trim();
  const normalizedId = normalizeOptionTokens(rawId);
  const normalizedLabel = normalizeOptionTokens(rawLabel);
  if (REJECT_OPTION_EN_RE.test(normalizedId) || REJECT_OPTION_EN_RE.test(normalizedLabel)) return false;
  if (REJECT_OPTION_ZH_RE.test(rawId) || REJECT_OPTION_ZH_RE.test(rawLabel)) return false;
  return (
    APPROVE_OPTION_EN_RE.test(normalizedId)
    || APPROVE_OPTION_EN_RE.test(normalizedLabel)
    || APPROVE_OPTION_ZH_RE.test(rawLabel)
  );
}

function formatDecisionWriteBackContent(item, { passive = false } = {}) {
  const chosenLabel = item.status === 'dismissed'
    ? '已忽略'
    : (item.chosenOption?.label || item.chosenOption?.id || '');
  const notePart = item.note ? `（备注：${item.note}）` : '';
  const isActiveWake = !passive && item.status === 'resolved';
  const shaPart = item.headSha
    ? ` [SHA: ${isActiveWake ? item.headSha : item.headSha.slice(0, 12)}]`
    : '';
  let prPart = '';
  if (isActiveWake && item.category === 'l3_merge' && (item.prNumber || item.prUrl)) {
    if (item.prNumber && item.prUrl) prPart = ` [PR #${item.prNumber}: ${item.prUrl}]`;
    else if (item.prNumber) prPart = ` [PR #${item.prNumber}]`;
    else prPart = ` [PR: ${item.prUrl}]`;
  }
  const header = `[待你拍板已处理] ${item.title} → ${chosenLabel}${notePart}${prPart}${shaPart}`;
  if (!isActiveWake) return header;

  const decId = String(item.decisionId || item.id || '').trim();
  if (item.category === 'l3_merge') {
    if (isL3ApprovalOption(item.chosenOption)) {
      if (FULL_SHA_RE.test(item.headSha || '')) {
        return `${header}\n[自动闭环指令] 用户已在「待你拍板」批准本次 L3 合并（decisionId=${decId}，绑定精确 HEAD SHA=${item.headSha}）。请立即核对目标 PR 当前 HEAD SHA 是否与 ${item.headSha} 完全一致且必选 CI 全绿：若一致请直接执行合并（使用 --match-head-commit ${item.headSha}）、验证主分支 CI/部署并清理临时 worktree/分支，最后汇报闭环结果；若 SHA 已变化或 CI 未通过，严禁合并并说明原因。`;
      }
      return `${header}\n[自动闭环指令] 用户已在「待你拍板」批准本次 L3 合并（decisionId=${decId}${item.headSha ? `，SHA=${item.headSha}` : ''}）。请先核对 PR 最新 HEAD SHA、必选 CI 与独立审查结论，确认无误后执行合并、验证部署并清理临时 worktree/分支，最后汇报闭环结果。`;
    }
    return `${header}\n[自动闭环指令] 用户在「待你拍板」未批准本次 L3 合并（decisionId=${decId}，选择=${chosenLabel}）。请勿执行合并，按用户决策处理并汇报状态。`;
  }

  const optId = String(item.chosenOption?.id || '').trim();
  return `${header}\n[自动闭环指令] 用户已在「待你拍板」完成拍板（decisionId=${decId}${optId ? `，optionId=${optId}` : ''}），请立即按上述决策继续执行并汇报结果。`;
}

function buildDecisionClientItemId(decisionId, attempt = 1) {
  const safe = String(decisionId || '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown';
  const n = Number.isSafeInteger(Number(attempt)) ? Number(attempt) : 1;
  if (n > 1) {
    const suffix = `_r${n}`;
    const maxSafe = Math.max(1, 64 - 'decision_'.length - suffix.length);
    return `decision_${safe.slice(0, maxSafe)}${suffix}`;
  }
  return `decision_${safe}`.slice(0, 64);
}

async function isReadonlyWatchTarget(store, session) {
  if (!session || !session.dshSessionId || session.kind === 'room') return false;
  if (typeof store.listHosts !== 'function') return true;
  const hosts = await store.listHosts();
  const host = (Array.isArray(hosts) ? hosts : []).find((item) => item && item.hostId === session.hostId);
  return Boolean(
    host?.adapterType === 'copilot-cli'
    && (host.workspaceTree || []).some((workspace) =>
      (workspace.sessions || []).some((entry) => entry && entry.sessionId === session.dshSessionId)),
  );
}

async function detectQueuedOrDispatched(store, sessionId, memberId, clientItemId, snapshotBody = null) {
  if (!sessionId || typeof store.getSession !== 'function') return null;
  const latestSession = await store.getSession(sessionId).catch(() => null);
  if (!latestSession) return null;
  const receipt = (latestSession.queueReceipts || []).find(
    (entry) => entry && entry.memberId === memberId && entry.clientItemId === clientItemId,
  );
  if (!receipt || !receipt.itemId) return null;
  const itemId = receipt.itemId;
  const turnId = `t_${itemId}`;
  const queuedTurns = Array.isArray(snapshotBody?.queuedTurns)
    ? snapshotBody.queuedTurns
    : (Array.isArray(latestSession.queuedTurns) ? latestSession.queuedTurns : []);
  if (queuedTurns.some((entry) => entry && entry.id === itemId)) {
    return { status: 'queued', turnId };
  }
  const hasDeniedOutbox = (latestSession.queueOutbox || []).some(
    (entry) => entry && entry.turnId === turnId && Boolean(entry.deniedAt),
  );
  if (hasDeniedOutbox) {
    return {
      status: 'write_back_only',
      turnId,
      ...(latestSession.queueError ? { error: String(latestSession.queueError).slice(0, 300) } : {}),
    };
  }
  const hasActiveOrDispatch = Boolean(
    latestSession.queueActiveTurns?.[turnId]
    || latestSession.queueDispatch?.turnId === turnId
    || (latestSession.queueOutbox || []).some((entry) => entry && entry.turnId === turnId && !entry.deniedAt),
  );
  if (hasActiveOrDispatch) {
    return { status: 'dispatched', turnId };
  }
  if (typeof store.getMessage === 'function') {
    const persisted = await store.getMessage(sessionId, `m_${turnId}`).catch(() => null);
    if (persisted?.role === 'user') {
      if (latestSession.queueError) {
        return { status: 'write_back_only', turnId, error: String(latestSession.queueError).slice(0, 300) };
      }
      return { status: 'dispatched', turnId };
    }
  }
  return null;
}

const MAX_ROLLOVER_HOPS = 8;

function normalizedRolloverRole(session) {
  const role = String(session?.sessionRole || '').trim();
  if (role) return role;
  return session?.isSuperMaster ? 'super_master' : '';
}

function matchesRolloverLineage(origin, candidate) {
  if (!origin || !candidate || candidate.hidden) return false;
  if (!origin.memberId || candidate.memberId !== origin.memberId) return false;
  if (Boolean(origin.isSuperMaster) !== Boolean(candidate.isSuperMaster)) return false;
  const originRole = normalizedRolloverRole(origin);
  const candidateRole = normalizedRolloverRole(candidate);
  if (originRole !== candidateRole || READONLY_INTERNAL_ROLES.has(originRole)) return false;
  if ((origin.projectId || '') !== (candidate.projectId || '')) return false;
  if (!origin.isSuperMaster && originRole !== PROJECT_COORDINATOR_ROLE) {
    const originRoot = origin.phaseRootSessionId || origin.sessionId;
    const candidateRoot = candidate.phaseRootSessionId || candidate.sessionId;
    if (!originRoot || originRoot !== candidateRoot) return false;
  }
  return true;
}

async function resolveLiveWakeTarget(store, sourceSessionId, initialSession) {
  if (!initialSession) return { session: null, sessionId: sourceSessionId, rolledOver: false };
  if (!initialSession.archivedAt && !initialSession.rolloverTargetId) {
    return { session: initialSession, sessionId: sourceSessionId, rolledOver: false };
  }
  if (typeof store?.getSession !== 'function') {
    return { session: initialSession, sessionId: sourceSessionId, rolledOver: false };
  }
  const visited = new Set([sourceSessionId]);
  let cur = initialSession;
  for (let hop = 0; hop < MAX_ROLLOVER_HOPS; hop += 1) {
    const nextId = String(cur.nextSessionId || cur.rolloverTargetId || '').trim();
    if (!nextId || visited.has(nextId)) break;
    visited.add(nextId);
    const next = await store.getSession(nextId).catch(() => null);
    if (!matchesRolloverLineage(initialSession, next)) break;
    cur = next;
    if (!cur.archivedAt && !cur.rolloverTargetId) {
      return { session: cur, sessionId: cur.sessionId, rolledOver: true };
    }
  }
  return { session: initialSession, sessionId: sourceSessionId, rolledOver: false };
}

async function detectAcrossSourceAndSuccessor(store, sourceSessionId, latestSource, memberId, clientItemId) {
  const candidates = [];
  const visited = new Set();
  const pushId = (sid) => {
    const clean = String(sid || '').trim();
    if (clean && !visited.has(clean)) {
      visited.add(clean);
      candidates.push(clean);
    }
  };
  pushId(sourceSessionId);
  if (latestSource && typeof store?.getSession === 'function') {
    let cur = latestSource;
    for (let hop = 0; hop < MAX_ROLLOVER_HOPS; hop += 1) {
      const nextId = String(cur.nextSessionId || cur.rolloverTargetId || '').trim();
      if (!nextId || visited.has(nextId)) break;
      const next = await store.getSession(nextId).catch(() => null);
      if (!matchesRolloverLineage(latestSource, next)) break;
      pushId(nextId);
      cur = next;
    }
  } else {
    pushId(latestSource?.nextSessionId);
    pushId(latestSource?.rolloverTargetId);
  }
  for (const sid of candidates) {
    const detected = await detectQueuedOrDispatched(store, sid, memberId, clientItemId, null);
    if (detected) return detected;
  }
  return null;
}

async function appendPassiveWriteBack(store, session, member, sourceSessionId, content) {
  if (!session || session.archivedAt || session.rolloverTargetId) return false;
  if (READONLY_INTERNAL_ROLES.has(session.sessionRole)) return false;
  if ((session.isSuperMaster || session.sessionRole === PROJECT_COORDINATOR_ROLE) && session.memberId !== member.memberId) {
    return false;
  }
  if (member.role !== ROLES.OWNER && session.memberId !== member.memberId) return false;
  if (typeof store.appendMessage !== 'function') return false;

  try {
    if (await isRelayOnlyTarget(store, session)) return false;
    if (await isReadonlyWatchTarget(store, session)) return false;
    if (isProjectCoordinator(session) && !await activeProjectForLead(store, session)) return false;
    const nodes = typeof store.listAgentNodes === 'function' ? await store.listAgentNodes() : [];
    const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((node) => [node.agentId, node]));
    if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
      return false;
    }
    await store.appendMessage(sourceSessionId, {
      role: 'user',
      content,
      senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });
    return true;
  } catch {
    return false;
  }
}

async function wakeOrWriteBackDecisionSource({
  store,
  request,
  member,
  item,
  viaHost = false,
  alreadyResolved = false,
  approvalDispatched = false,
  approvalAuthorized = true,
  chiefHandoffWake = null,
  questionDispatched = false,
  clientItemId: explicitClientItemId = '',
  skipPassiveFallback = false,
  enqueueSessionTurnImpl = null,
}) {
  if (viaHost || alreadyResolved) {
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: '',
      sessionWakeStatus: 'skipped',
    };
  }

  if (chiefHandoffWake) {
    const session = item.sourceSessionId && typeof store.getSession === 'function'
      ? await store.getSession(item.sourceSessionId).catch(() => null)
      : null;
    const passiveContent = formatDecisionWriteBackContent(item, { passive: true });
    const writeBackOk = (!skipPassiveFallback && session && !session.archivedAt)
      ? await appendPassiveWriteBack(store, session, member, item.sourceSessionId, passiveContent)
      : false;
    return {
      writeBackOk,
      turnDispatched: chiefHandoffWake.sessionWakeStatus === 'dispatched',
      turnQueued: chiefHandoffWake.sessionWakeStatus === 'queued',
      wakeTurnId: chiefHandoffWake.wakeTurnId || '',
      wakeClientItemId: '',
      sessionWakeStatus: chiefHandoffWake.sessionWakeStatus,
      ...(chiefHandoffWake.wakeError ? { wakeError: chiefHandoffWake.wakeError } : {}),
    };
  }

  if (!item.sourceSessionId) {
    const noSessionStatus = item.approvalId
      ? (approvalDispatched ? 'approval_dispatched' : (approvalAuthorized ? 'dispatch_failed' : 'forbidden'))
      : (questionDispatched ? 'question_dispatched' : 'skipped');
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: '',
      sessionWakeStatus: noSessionStatus,
      ...(noSessionStatus === 'dispatch_failed'
        ? { wakeError: '实时审批指令未能送达宿主机，请确认宿主机在线后重试。' }
        : (noSessionStatus === 'forbidden' ? { wakeError: '当前账号无权向目标宿主机派发审批指令。' } : {})),
    };
  }

  const rawSourceSession = typeof store.getSession === 'function'
    ? await store.getSession(item.sourceSessionId).catch(() => null)
    : null;
  const isLiveHookOnly = Boolean(item.approvalId || (item.questionId && !item.questionTimedOut && questionDispatched));
  const resolvedTarget = isLiveHookOnly
    ? { session: rawSourceSession, sessionId: item.sourceSessionId, rolledOver: false }
    : await resolveLiveWakeTarget(store, item.sourceSessionId, rawSourceSession);
  const session = resolvedTarget.session;
  const wakeSessionId = resolvedTarget.sessionId || item.sourceSessionId;
  if (!session || session.archivedAt) {
    const archivedStatus = item.approvalId
      ? (approvalDispatched ? 'approval_dispatched' : (approvalAuthorized ? 'dispatch_failed' : 'forbidden'))
      : (questionDispatched ? 'question_dispatched' : 'skipped');
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: '',
      sessionWakeStatus: archivedStatus,
      ...(archivedStatus === 'skipped' ? { wakeError: '原会话已归档或不存在，无法自动唤醒。' } : {}),
    };
  }

  const passiveContent = formatDecisionWriteBackContent(item, { passive: true });
  const wakeContent = formatDecisionWriteBackContent(item, { passive: false });

  // Runtime approval and live question hooks already wake the blocked turn via realtime frames;
  // dismissed items intentionally record an audit line without waking the Agent.
  const isLiveQuestionHandled = Boolean(item.questionId && !item.questionTimedOut && questionDispatched);
  if (item.approvalId || isLiveQuestionHandled || item.status === 'dismissed') {
    const writeBackOk = skipPassiveFallback
      ? false
      : await appendPassiveWriteBack(store, session, member, wakeSessionId, passiveContent);
    const sessionWakeStatus = item.approvalId
      ? (approvalDispatched ? 'approval_dispatched' : (approvalAuthorized ? 'dispatch_failed' : 'forbidden'))
      : (isLiveQuestionHandled ? 'question_dispatched' : (writeBackOk ? 'dismissed' : 'skipped'));
    const wakeError = sessionWakeStatus === 'dispatch_failed'
      ? '实时审批指令未能送达宿主机，请确认宿主机在线后重试或前往原会话确认。'
      : (sessionWakeStatus === 'forbidden' ? '当前账号无权向目标宿主机派发审批指令。' : '');
    return {
      writeBackOk,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: '',
      sessionWakeStatus,
      ...(wakeError ? { wakeError } : {}),
    };
  }

  const wakeFn = typeof enqueueSessionTurnImpl === 'function'
    ? enqueueSessionTurnImpl
    : require('../functions/sessionQueue').enqueueSessionTurn;
  const clientItemId = explicitClientItemId || buildDecisionClientItemId(item.decisionId);

  let wakeRes = null;
  let caughtErr = null;
  try {
    wakeRes = await wakeFn(
      {
        method: 'POST',
        headers: request.headers,
        params: { sessionId: wakeSessionId },
      },
      {
        prompt: wakeContent,
        clientItemId,
      },
    );
  } catch (err) {
    caughtErr = err;
  }

  if (wakeRes && wakeRes.status >= 200 && wakeRes.status < 300) {
    const body = wakeRes.jsonBody && typeof wakeRes.jsonBody === 'object' ? wakeRes.jsonBody : {};
    if (body.relayOnly) {
      const dispatched = Boolean(body.realtimeDispatched);
      return {
        writeBackOk: true,
        turnDispatched: dispatched,
        turnQueued: !dispatched,
        wakeTurnId: String(body.turnId || ''),
        wakeClientItemId: clientItemId,
        sessionWakeStatus: dispatched ? 'dispatched' : 'queued',
      };
    }
    const targetSessionId = body.sessionId || wakeSessionId;
    const detected = await detectQueuedOrDispatched(store, targetSessionId, member.memberId, clientItemId, body);
    if (detected?.status === 'queued') {
      return {
        writeBackOk: true,
        turnDispatched: false,
        turnQueued: true,
        wakeTurnId: detected.turnId,
        wakeClientItemId: clientItemId,
        sessionWakeStatus: 'queued',
      };
    }
    if (detected?.status === 'dispatched') {
      return {
        writeBackOk: true,
        turnDispatched: true,
        turnQueued: false,
        wakeTurnId: detected.turnId,
        wakeClientItemId: clientItemId,
        sessionWakeStatus: 'dispatched',
      };
    }
    if (detected?.status === 'write_back_only') {
      return {
        writeBackOk: true,
        turnDispatched: false,
        turnQueued: false,
        wakeTurnId: '',
        wakeClientItemId: clientItemId,
        sessionWakeStatus: 'write_back_only',
        ...(detected.error ? { wakeError: detected.error } : {}),
      };
    }
    if (body.turnId) {
      return {
        writeBackOk: true,
        turnDispatched: true,
        turnQueued: false,
        wakeTurnId: String(body.turnId),
        wakeClientItemId: clientItemId,
        sessionWakeStatus: 'dispatched',
      };
    }
    const latestTargetOnOk = typeof store.getSession === 'function'
      ? await store.getSession(wakeSessionId).catch(() => null)
      : null;
    const writeBackOk = skipPassiveFallback
      ? true
      : await appendPassiveWriteBack(store, latestTargetOnOk, member, wakeSessionId, passiveContent);
    return {
      writeBackOk,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: clientItemId,
      sessionWakeStatus: writeBackOk ? 'write_back_only' : 'skipped',
    };
  }

  // Re-read target session after wake attempt (coordinator rollover may have archived target and enqueued on successor).
  const latestTarget = typeof store.getSession === 'function'
    ? await store.getSession(wakeSessionId).catch(() => null)
    : null;
  const partial = await detectAcrossSourceAndSuccessor(
    store,
    wakeSessionId,
    latestTarget,
    member.memberId,
    clientItemId,
  );
  if (partial?.status === 'queued') {
    return {
      writeBackOk: true,
      turnDispatched: false,
      turnQueued: true,
      wakeTurnId: partial.turnId,
      wakeClientItemId: clientItemId,
      sessionWakeStatus: 'queued',
    };
  }
  if (partial?.status === 'dispatched') {
    return {
      writeBackOk: true,
      turnDispatched: true,
      turnQueued: false,
      wakeTurnId: partial.turnId,
      wakeClientItemId: clientItemId,
      sessionWakeStatus: 'dispatched',
    };
  }
  if (partial?.status === 'write_back_only') {
    return {
      writeBackOk: true,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: clientItemId,
      sessionWakeStatus: 'write_back_only',
      ...(partial.error ? { wakeError: partial.error } : {}),
    };
  }

  const status = Number(wakeRes?.status) || 500;
  const code = String(wakeRes?.jsonBody?.code || '');
  const wakeError = String(
    wakeRes?.jsonBody?.error || caughtErr?.message || 'Failed to wake source session.',
  ).slice(0, 300);

  if (status === 401 || status === 403 || status === 404 || HARD_DENIAL_CODES.has(code)) {
    return {
      writeBackOk: false,
      turnDispatched: false,
      turnQueued: false,
      wakeTurnId: '',
      wakeClientItemId: clientItemId,
      sessionWakeStatus: status === 403 ? 'forbidden' : 'skipped',
      wakeError,
    };
  }

  const writeBackOk = skipPassiveFallback
    ? true
    : await appendPassiveWriteBack(store, latestTarget, member, wakeSessionId, passiveContent);
  return {
    writeBackOk,
    turnDispatched: false,
    turnQueued: false,
    wakeTurnId: '',
    wakeClientItemId: clientItemId,
    sessionWakeStatus: writeBackOk ? 'write_back_only' : 'skipped',
    wakeError,
  };
}

module.exports = {
  buildDecisionClientItemId,
  detectAcrossSourceAndSuccessor,
  formatDecisionWriteBackContent,
  isL3ApprovalOption,
  wakeOrWriteBackDecisionSource,
};
