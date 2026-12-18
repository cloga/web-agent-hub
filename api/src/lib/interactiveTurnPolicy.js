'use strict';

const { projectLeadReasoningMode } = require('./chatPreferences');
const {
  DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY, buildSuperMasterSystemPrompt, isInteractiveSuperMasterSession,
  resolveSuperMasterTurnEffort,
} = require('./superMaster');
const { loadSuperMasterMemoryBlock } = require('./superMasterMemory');
const { resolveSuperMasterTurnReasoning } = require('./superMasterReasoning');
const { loadSuperMasterPolicy } = require('./superMasterVerificationHandlers');
const { buildProjectOrchestrationPrompt } = require('./projects');

async function resolveInteractiveTurnPolicy({
  store, member, session, orchestrateOnly, projectLead, projectLeadLocalEditPolicy, history,
  turnOverrideEffort, prompt, effectivePrompt, attachments, pageContext,
}) {
  const policy = await loadSuperMasterPolicy(store, member, { orchestrateOnly, fallbackOnReadError: !orchestrateOnly && !projectLead });
  const chief = Boolean(session.isSuperMaster);
  const localEditPolicy = chief ? policy.localEditPolicy || DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY
    : projectLead ? projectLeadLocalEditPolicy || 'orchestrate_only' : '';
  const systemPrompt = chief ? buildSuperMasterSystemPrompt(policy, isInteractiveSuperMasterSession(session)
    ? '' : await loadSuperMasterMemoryBlock(store, session.memberId))
    : projectLead ? buildProjectOrchestrationPrompt(policy, localEditPolicy) : '';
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
  return { systemPrompt, localEditPolicy, capabilityPacks, reasoning, reasoningEffort, reasoningEffortSource };
}

module.exports = { resolveInteractiveTurnPolicy };
