'use strict';

const { projectLeadReasoningMode } = require('./chatPreferences');
const {
  DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY, buildSuperMasterSystemPrompt, isInteractiveSuperMasterSession,
  resolveSuperMasterEffectiveModel, resolveSuperMasterTurnEffort,
} = require('./superMaster');
const { loadSuperMasterMemoryBlock } = require('./superMasterMemory');
const { resolveSuperMasterTurnReasoning } = require('./superMasterReasoning');
const { loadSuperMasterPolicy } = require('./superMasterVerificationHandlers');

async function resolveInteractiveTurnPolicy({
  store, member, session, host, orchestrateOnly, projectLead, history,
  turnOverrideEffort, prompt, effectivePrompt, attachments, pageContext,
}) {
  const policy = await loadSuperMasterPolicy(store, member, { orchestrateOnly, fallbackOnReadError: !orchestrateOnly });
  const chief = Boolean(session.isSuperMaster);
  const systemPrompt = chief ? buildSuperMasterSystemPrompt(policy, isInteractiveSuperMasterSession(session)
    ? '' : await loadSuperMasterMemoryBlock(store, session.memberId)) : '';
  const localEditPolicy = chief ? policy.localEditPolicy || DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY : '';
  const capabilityPacks = Array.isArray(policy.capabilityPacks) ? policy.capabilityPacks.filter((p) => p && p.enabled !== false) : [];
  const recentMessages = history.slice(-12);
  const reasoning = resolveSuperMasterTurnReasoning({
    policyEffort: projectLead ? projectLeadReasoningMode(session, policy.reasoningEffort) : policy.reasoningEffort,
    turnOverrideEffort, prompt, attachments, historyCount: history.length, recentMessages,
    hasWorkOrderContext: recentMessages.slice(-6).some((m) => m && (m.dispatchMeta?.workOrderId || m.superMasterVerificationMeta?.workOrderId)),
  });
  const { reasoningEffort, reasoningEffortSource } = reasoning.selectedMode === 'auto'
    ? resolveSuperMasterTurnEffort(projectLead ? { ...policy, reasoningEffort: 'auto' } : policy, {
      prompt: effectivePrompt, attachments, pageContext,
    })
    : {
      reasoningEffort: reasoning.requestedEffort,
      reasoningEffortSource: reasoning.selectedMode === 'adaptive' ? `adaptive:${reasoning.classifierReason}`
        : (reasoning.isOneTurnOverride ? 'turn_override' : 'policy'),
    };
  const model = chief ? resolveSuperMasterEffectiveModel(session.preferredModel || '', host || null) : null;
  return {
    systemPrompt, localEditPolicy, capabilityPacks, reasoning, reasoningEffort, reasoningEffortSource,
    effectiveModel: model?.effectiveModel, modelFallbackNotice: model?.fallback ? model.reason : '',
  };
}

module.exports = { resolveInteractiveTurnPolicy };
