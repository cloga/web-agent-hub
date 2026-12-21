import { buildShadowParityEntry } from '../lib/workOrderEnvelope.js';

export const SHADOW_ACTIVITY_NAMES = Object.freeze({
  RECORD_SHADOW_INTENT: 'recordShadowIntentActivity',
  PROBE_SHADOW_EVIDENCE: 'probeShadowEvidenceActivity',
  CHECK_SHADOW_CI_STATUS: 'checkShadowCiStatusActivity',
  READ_SHADOW_GITHUB_MERGE: 'readShadowGitHubMergeActivity',
  VERIFY_SHADOW_DEPLOY_PROOF: 'verifyShadowDeployProofActivity',
});

export async function recordShadowIntentActivity(input, context) {
  const entry = buildShadowParityEntry({
    instanceId: input?.instanceId || '',
    fromState: input?.fromState || null,
    toState: input?.toState || null,
    intent: input?.intent || 'noop',
    idempotencyKey: input?.idempotencyKey || '',
    observedLegacyState: input?.observedLegacyState || null,
    timestampIso: input?.timestampIso || null,
    detail: input?.detail || null,
  });

  if (typeof context?.log === 'function') {
    context.log(JSON.stringify(entry));
  }

  return {
    recorded: true,
    shadowMode: true,
    sideEffectExecuted: false,
    durableShadowParity: entry,
  };
}

export async function probeShadowEvidenceActivity(input) {
  return {
    shadowMode: true,
    sideEffectExecuted: false,
    idempotencyKey: input?.idempotencyKey || '',
    outcome: input?.simulatedOutcome || 'inconclusive',
    receipt: input?.simulatedReceipt || null,
  };
}

export async function checkShadowCiStatusActivity(input) {
  return {
    shadowMode: true,
    sideEffectExecuted: false,
    idempotencyKey: input?.idempotencyKey || '',
    status: input?.simulatedStatus || 'in_flight',
    headSha: input?.headSha || null,
  };
}

export async function readShadowGitHubMergeActivity(input) {
  return {
    shadowMode: true,
    sideEffectExecuted: false,
    readOnly: true,
    idempotencyKey: input?.idempotencyKey || '',
    merged: Boolean(input?.simulatedMerged),
    mergeCommitSha: input?.simulatedMergeCommitSha || null,
    attempt: Number(input?.attempt || 1),
  };
}

export async function verifyShadowDeployProofActivity(input) {
  return {
    shadowMode: true,
    sideEffectExecuted: false,
    readOnly: true,
    idempotencyKey: input?.idempotencyKey || '',
    status: input?.simulatedStatus || 'not_applicable',
    deployCommitSha: input?.simulatedDeployCommitSha || null,
  };
}

export function registerWorkOrderShadowActivities(df) {
  df.app.activity(SHADOW_ACTIVITY_NAMES.RECORD_SHADOW_INTENT, { handler: recordShadowIntentActivity });
  df.app.activity(SHADOW_ACTIVITY_NAMES.PROBE_SHADOW_EVIDENCE, { handler: probeShadowEvidenceActivity });
  df.app.activity(SHADOW_ACTIVITY_NAMES.CHECK_SHADOW_CI_STATUS, { handler: checkShadowCiStatusActivity });
  df.app.activity(SHADOW_ACTIVITY_NAMES.READ_SHADOW_GITHUB_MERGE, { handler: readShadowGitHubMergeActivity });
  df.app.activity(SHADOW_ACTIVITY_NAMES.VERIFY_SHADOW_DEPLOY_PROOF, { handler: verifyShadowDeployProofActivity });
}
