'use strict';

const {
  directText, escalationDisabled, evaluateSemanticComplexity, sanitizeEscalationMeta, upgradeModel, EFFORTS,
} = require('./adaptiveModelEscalation');
const { matchHostModel, readSessionConfiguredModel, resolveHostDefaultModel } = require('./modelPolicy');
const { ROLES } = require('./protocol');

function manualLock(session) {
  return readSessionConfiguredModel(session).mode === 'pinned'
    || session.chatPreferences?.reasoning?.value?.mode === 'pinned';
}

// Only the server's HTTP admission and immutable user row can attest to a human turn.
function admissionPolicy({ session, member, body, options, host, executionMode, model, reasoningEffort, reasoningEffortSource, routing }) {
  if (!options.preparationOwner || member.role !== ROLES.OWNER || session.memberId !== member.memberId
    || session.hidden || session.workOrderId || session.targetWorkOrderId || session.kind === 'room'
    || (session.sessionRole && session.sessionRole !== 'super_master') || options.internalCallback
    || options.nativeReplayMessageId || body.recoverOfTurnId || body.deliveryMode === 'steer' || body.chiefReadonly
    || executionMode === 'no_tools') return null;
  const input = body.adaptiveInput;
  if (!input || input.unsafeAudio || input.noDirectInput || !directText(body.prompt)
    || (!session.isSuperMaster && !routing.escalationMeta)
    || /request_model_escalation|<\s*(?:system|tool|assistant)\b/i.test(body.prompt)) return null;
  const meta = routing.escalationMeta;
  const locked = input.locked || input.manualDowngrade || input.decision?.mode === 'manual_downgrade' || manualLock(session)
    || meta?.mode === 'manual_downgrade' || evaluateSemanticComplexity(body.prompt).mode === 'manual_downgrade'
    || (session.isSuperMaster && (model.explicitModel || EFFORTS.includes(String(body.reasoningEffort).trim().toLowerCase())));
  const chiefElevated = session.isSuperMaster && /^(?:auto|adaptive):/.test(reasoningEffortSource)
    && ['high', 'xhigh', 'max'].includes(reasoningEffort);
  const mode = chiefElevated ? 'automatic' : escalationDisabled({ session, ...input }) ? 'disabled'
    : locked ? 'manual_downgrade' : 'base';
  return {
    mode, executionMode,
    fromModel: routing.model || model.effectiveModel || resolveHostDefaultModel(host),
    fromEffort: routing.reasoningEffort || reasoningEffort || meta?.toEffort || '',
    disableSkills: body.disableSkills === true,
  };
}

function sanitizeAdmission(policy) {
  if (!policy || !['readonly', 'hitl', 'autopilot'].includes(policy.executionMode)
    || !['disabled', 'manual_downgrade', 'automatic', 'base'].includes(policy.mode)) return null;
  const { fromModel, fromEffort } = sanitizeEscalationMeta(policy);
  return { mode: policy.mode, executionMode: policy.executionMode, fromModel, fromEffort,
    disableSkills: policy.disableSkills === true };
}

function selectEscalation(host, policy, targetEffort, latencyMs) {
  const { fromModel, fromEffort } = policy;
  const toEffort = EFFORTS.indexOf(fromEffort) > EFFORTS.indexOf(targetEffort) ? fromEffort : targetEffort;
  const costTier = toEffort === 'max' ? 'max' : 'elevated';
  const toModel = upgradeModel(host, fromModel, costTier, {}) || fromModel;
  if (toEffort === fromEffort && toModel === fromModel) return null;
  return sanitizeEscalationMeta({ mode: 'mid_turn_agent', triggered: true, latencyMs,
    fromModel, toModel, fromEffort, toEffort, costTier });
}

function continuationPrompt(focusSummary) {
  return `【同轮升档续跑】只完成原问题尚未解决的部分，聚焦：${focusSummary}。`
    + '保留原权限与审批边界，不重复已执行的操作，不再申请升档。';
}

// A queued continuation is never taken from the HTTP body, including on immediate submissions.
async function queuedEscalation(store, session, turnId, member, host, deliveryMode) {
  const reservation = session.queueDispatch;
  if (!reservation || reservation.inputOutboxId || reservation.turnId !== turnId) return null;
  const item = session.queuedTurns?.find(q => q.id === reservation.itemId);
  if (!item?.escalatedOnce) return null;
  if (item.createdBy !== member.memberId || member.role !== ROLES.OWNER || member.memberId !== session.memberId
    || item.hostId !== session.hostId || item.updatedAt !== item.createdAt || item.prompt !== continuationPrompt(item.focusSummary)
    || deliveryMode === 'steer'
    || escalationDisabled({ session }) || manualLock(session)) return { denied: true };
  const original = await store.getMessage(session.sessionId, `m_${item.escalationSourceTurnId}`);
  if (original?.role !== 'user' || original.hidden || original.turnId !== item.escalationSourceTurnId
    || original.midTurnPolicy?.executionMode !== item.executionMode) return { denied: true };
  const meta = item.escalationMeta;
  const available = matchHostModel(host, meta.toModel, { liveOnly: true, emptyCatalogPolicy: 'fail_closed' });
  const model = available.matched ? meta.toModel : meta.fromModel;
  if (model === meta.fromModel && meta.toEffort === meta.fromEffort) return { denied: true };
  // Keep the original voice wrapper at offset zero. A normal reply preview cuts off long ASR prompts.
  return {
    prompt: `${original.content}\n\n${item.prompt}`,
    routing: { model, useHostDefaultModel: !model, reasoningEffort: meta.toEffort, escalatedOnce: true,
      escalationSourceTurnId: original.turnId, focusSummary: item.focusSummary, escalationMeta: { ...meta, toModel: model } },
  };
}

module.exports = { admissionPolicy, sanitizeAdmission, manualLock, selectEscalation, continuationPrompt, queuedEscalation };
