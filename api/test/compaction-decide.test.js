'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  modelTokenizerFamily,
  isCrossModelFamily,
  thrashReArmGrowthTokens,
  thrashReArmThresholdTokens,
  decideTurnCompaction,
} = require('../src/lib/compactionDecide');
const {
  JOURNAL_WARNING_BYTES,
  evaluateDirectPhaseRolloverRecommendation,
} = require('../src/lib/directPhase');
const {
  evaluateCoordinatorCompactionRecommendation,
} = require('../src/lib/coordinatorPhase');

test('modelTokenizerFamily classifies raw and provider-prefixed models into coarse tokenizer families', () => {
  assert.equal(modelTokenizerFamily('claude-sonnet-4'), 'claude');
  assert.equal(modelTokenizerFamily('anthropic:claude-opus-4.6'), 'claude');
  assert.equal(modelTokenizerFamily('openrouter:anthropic/claude-3.7-sonnet'), 'claude');
  assert.equal(modelTokenizerFamily('bedrock:anthropic.claude-3-5-haiku'), 'claude');

  assert.equal(modelTokenizerFamily('gemini-2.5-pro'), 'gemini');
  assert.equal(modelTokenizerFamily('google:gemini-2.5-flash'), 'gemini');
  assert.equal(modelTokenizerFamily('vertex:gemini-3-pro'), 'gemini');

  assert.equal(modelTokenizerFamily('deepseek-chat'), 'deepseek');
  assert.equal(modelTokenizerFamily('deepseek:deepseek-r1'), 'deepseek');

  assert.equal(modelTokenizerFamily('qwen3-coder'), 'qwen');
  assert.equal(modelTokenizerFamily('dashscope:qwen-2.5-72b'), 'qwen');
  assert.equal(modelTokenizerFamily('qwq-32b'), 'qwen');

  assert.equal(modelTokenizerFamily('glm-4.5'), 'glm');
  assert.equal(modelTokenizerFamily('zhipu:glm-4-plus'), 'glm');
  assert.equal(modelTokenizerFamily('chatglm3-6b'), 'glm');

  assert.equal(modelTokenizerFamily('gpt-5.4'), 'openai');
  assert.equal(modelTokenizerFamily('openai:gpt-4.1'), 'openai');
  assert.equal(modelTokenizerFamily('copilot:gpt-5.3-codex'), 'openai');
  assert.equal(modelTokenizerFamily('o3-mini'), 'openai');
  assert.equal(modelTokenizerFamily('o4-mini'), 'openai');

  // Unknown or malformed inputs collapse cleanly to empty string.
  assert.equal(modelTokenizerFamily('llama-3.3-70b'), '');
  assert.equal(modelTokenizerFamily('mistral-large'), '');
  assert.equal(modelTokenizerFamily(''), '');
  assert.equal(modelTokenizerFamily(null), '');
});

test('isCrossModelFamily returns true only when both families are known and distinct', () => {
  assert.equal(isCrossModelFamily('gemini-2.5-pro', 'claude-sonnet-4'), true);
  assert.equal(isCrossModelFamily('openai:gpt-5.4', 'deepseek:deepseek-r1'), true);
  assert.equal(isCrossModelFamily('qwen3-coder', 'glm-4.5'), true);

  assert.equal(isCrossModelFamily('claude-sonnet-4', 'claude-opus-4.6'), false);
  assert.equal(isCrossModelFamily('gpt-4.1', 'o3-mini'), false);
  assert.equal(isCrossModelFamily('llama-3', 'claude-sonnet-4'), false);
  assert.equal(isCrossModelFamily('', 'gpt-5.4'), false);
});

test('thrashReArmGrowthTokens and thrashReArmThresholdTokens enforce bounded growth and anti-thrash headroom', () => {
  assert.equal(thrashReArmGrowthTokens(200_000), 20_000);
  assert.equal(thrashReArmGrowthTokens(1_000_000), 50_000);
  assert.equal(thrashReArmGrowthTokens(8), 1);

  // Normal regime: suspended + growth <= 95% ceiling
  assert.equal(thrashReArmThresholdTokens(200_000, 150_000), 170_000);
  // 95% ceiling regime with plenty of headroom (>= minHeadroom = 5_000)
  assert.equal(thrashReArmThresholdTokens(200_000, 180_000), 190_000);
  // Near 95% ceiling: guarantees at least floor(growth * 0.25) = 5_000 headroom
  assert.equal(thrashReArmThresholdTokens(200_000, 188_000), 193_000);
  assert.equal(thrashReArmThresholdTokens(200_000, 190_000), 195_000);
  // Very near context window ceiling: caps at contextWindow while staying strictly > suspended
  assert.equal(thrashReArmThresholdTokens(200_000, 198_000), 200_000);
  // At or above context window ceiling: guarantees suspended + 1 so steady-state never thrashes per turn
  assert.equal(thrashReArmThresholdTokens(200_000, 200_000), 200_001);
  assert.equal(thrashReArmThresholdTokens(200_000, 205_000), 205_001);
});

test('decideTurnCompaction preserves same-family wireRatio/stored usage and discards stale ratio/stored on cross-family switch', () => {
  // Same-family: keeps wireRatio and trusts stored usage from same tokenizer family.
  const sameFamily = decideTurnCompaction({
    estimatedTokens: 120_000,
    storedUsageTokens: 165_000,
    wireRatio: 1.25,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'claude-sonnet-4',
    nextModel: 'claude-opus-4.6',
  });
  assert.equal(sameFamily.crossModelFamily, false);
  assert.equal(sameFamily.effectiveWireRatio, 1.25);
  assert.equal(sameFamily.effectiveTokens, 165_000);
  assert.equal(sameFamily.shouldCompact, true);
  assert.equal(sameFamily.nextThrashPhase, 'normal');

  // Cross-family switch (high stale stored & high stale wireRatio, low fresh estimate):
  // discards stale wireRatio (resets to 1.0) and avoids false-positive compaction.
  const crossFalsePosAvoided = decideTurnCompaction({
    estimatedTokens: 110_000,
    storedUsageTokens: 185_000,
    wireRatio: 1.6,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gemini-2.5-pro',
    nextModel: 'claude-sonnet-4',
  });
  assert.equal(crossFalsePosAvoided.crossModelFamily, true);
  assert.equal(crossFalsePosAvoided.effectiveWireRatio, 1.0);
  assert.equal(crossFalsePosAvoided.effectiveTokens, 110_000);
  assert.equal(crossFalsePosAvoided.shouldCompact, false);

  // Cross-family switch (low stale wireRatio, high fresh estimate):
  // discards stale 0.5 wireRatio so compaction triggers accurately.
  const crossTruePos = decideTurnCompaction({
    estimatedTokens: 170_000,
    storedUsageTokens: 90_000,
    wireRatio: 0.5,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'claude-sonnet-4',
    nextModel: 'deepseek-chat',
  });
  assert.equal(crossTruePos.crossModelFamily, true);
  assert.equal(crossTruePos.effectiveWireRatio, 1.0);
  assert.equal(crossTruePos.effectiveTokens, 170_000);
  assert.equal(crossTruePos.shouldCompact, true);

  // Cross-family switch with estimatedTokens: 0 or omitted MUST NOT fall back to stale storedUsageTokens.
  const crossZeroEstimate = decideTurnCompaction({
    estimatedTokens: 0,
    storedUsageTokens: 185_000,
    wireRatio: 1.4,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gemini-2.5-pro',
    nextModel: 'claude-sonnet-4',
  });
  assert.equal(crossZeroEstimate.crossModelFamily, true);
  assert.equal(crossZeroEstimate.effectiveWireRatio, 1.0);
  assert.equal(crossZeroEstimate.effectiveTokens, 0);
  assert.equal(crossZeroEstimate.shouldCompact, false);

  const crossOmittedEstimate = decideTurnCompaction({
    storedUsageTokens: 185_000,
    wireRatio: 1.4,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gemini-2.5-pro',
    nextModel: 'claude-sonnet-4',
  });
  assert.equal(crossOmittedEstimate.crossModelFamily, true);
  assert.equal(crossOmittedEstimate.effectiveWireRatio, 1.0);
  assert.equal(crossOmittedEstimate.effectiveTokens, 0);
  assert.equal(crossOmittedEstimate.shouldCompact, false);
});

test('decideTurnCompaction suspended thrash phase suppresses compaction until re-arm hysteresis threshold', () => {
  // Suspended at 165k in 200k window -> re-arm threshold = 185k.
  const suppressed = decideTurnCompaction({
    estimatedTokens: 178_000,
    storedUsageTokens: 178_000,
    wireRatio: 1.0,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gpt-5.4',
    nextModel: 'gpt-5.4',
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 165_000,
  });
  assert.equal(suppressed.shouldCompact, false);
  assert.equal(suppressed.nextThrashPhase, 'suspended');
  assert.equal(suppressed.nextSuspendedAtTokens, 165_000);
  assert.equal(suppressed.reason, 'thrash_suspended');

  // Growth crosses re-arm threshold (185k) -> re-arms and triggers compaction.
  const reArmed = decideTurnCompaction({
    estimatedTokens: 185_000,
    storedUsageTokens: 185_000,
    wireRatio: 1.0,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gpt-5.4',
    nextModel: 'gpt-5.4',
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 165_000,
  });
  assert.equal(reArmed.shouldCompact, true);
  assert.equal(reArmed.nextThrashPhase, 'normal');
  assert.equal(reArmed.nextSuspendedAtTokens, null);
  assert.equal(reArmed.reason, 'rearmed_threshold');

  // Dropping below threshold (e.g. after model switch) re-arms cleanly without compacting.
  const dropped = decideTurnCompaction({
    estimatedTokens: 120_000,
    storedUsageTokens: 180_000,
    wireRatio: 1.4,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gemini-2.5-pro',
    nextModel: 'claude-sonnet-4',
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 165_000,
  });
  assert.equal(dropped.shouldCompact, false);
  assert.equal(dropped.crossModelFamily, true);
  assert.equal(dropped.effectiveWireRatio, 1.0);
  assert.equal(dropped.nextThrashPhase, 'normal');
  assert.equal(dropped.nextSuspendedAtTokens, null);

  // Cross-family switch from larger context window (Gemini 1M suspended at 850k) to smaller
  // context window (Claude 200k at 195k): stale anchor > new contextWindow must expire and re-arm.
  const shrunkWindow = decideTurnCompaction({
    estimatedTokens: 195_000,
    storedUsageTokens: 850_000,
    wireRatio: 1.2,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gemini-2.5-pro',
    nextModel: 'claude-sonnet-4',
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 850_000,
  });
  assert.equal(shrunkWindow.crossModelFamily, true);
  assert.equal(shrunkWindow.effectiveWireRatio, 1.0);
  assert.equal(shrunkWindow.effectiveTokens, 195_000);
  assert.equal(shrunkWindow.shouldCompact, true);
  assert.equal(shrunkWindow.nextThrashPhase, 'normal');
  assert.equal(shrunkWindow.nextSuspendedAtTokens, null);

  // Same-family steady-state overflow above contextWindow preserves suspendedAt + 1 anti-thrash guard.
  const sameFamilyOverflow = decideTurnCompaction({
    estimatedTokens: 205_000,
    storedUsageTokens: 205_000,
    wireRatio: 1.0,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'claude-sonnet-4',
    nextModel: 'claude-sonnet-4',
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 205_000,
  });
  assert.equal(sameFamilyOverflow.shouldCompact, false);
  assert.equal(sameFamilyOverflow.nextThrashPhase, 'suspended');
  assert.equal(sameFamilyOverflow.nextSuspendedAtTokens, 205_000);
  assert.equal(sameFamilyOverflow.reason, 'thrash_suspended');

  // Cross-family switch with anchor within the new contextWindow preserves hysteresis.
  const crossWithinWindow = decideTurnCompaction({
    estimatedTokens: 170_000,
    storedUsageTokens: 170_000,
    wireRatio: 1.0,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    prevModel: 'gemini-2.5-pro',
    nextModel: 'claude-sonnet-4',
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 165_000,
  });
  assert.equal(crossWithinWindow.shouldCompact, false);
  assert.equal(crossWithinWindow.nextThrashPhase, 'suspended');
  assert.equal(crossWithinWindow.nextSuspendedAtTokens, 165_000);

  // Invalid contextWindow fails safe.
  const invalidCw = decideTurnCompaction({ estimatedTokens: 100_000, contextWindow: 0 });
  assert.equal(invalidCw.shouldCompact, false);
  assert.equal(invalidCw.reason, 'invalid_context_window');
});

test('evaluateDirectPhaseRolloverRecommendation integrates cross-family anti-thrash telemetry while remaining backward-compatible', () => {
  const baseSession = {
    sessionId: 's_direct_compact',
    kind: 'direct',
    journalBytes: 1024,
    preferredModel: 'claude-sonnet-4',
  };
  const messages = [
    {
      role: 'assistant',
      effectiveModel: 'gemini-2.5-pro',
      turnTelemetry: { tokenUsage: { inputTokens: 185_000, contextLimit: 200_000 } },
    },
  ];

  // Existing 2-arg call without compaction options preserves exact legacy behavior.
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, messages), null);

  // 2-arg call with persisted session compactionState (omitted estimatedTokens) on cross-family switch
  // MUST NOT falsely trigger compaction_pressure using Gemini's stale 185k stored usage.
  assert.equal(
    evaluateDirectPhaseRolloverRecommendation(
      { ...baseSession, compactionState: { thresholdRatio: 0.8, wireRatio: 1.4 } },
      messages,
    ),
    null,
  );
  // 3-arg call with omitted estimatedTokens also discards Gemini's stale stored usage.
  assert.equal(
    evaluateDirectPhaseRolloverRecommendation(baseSession, messages, { thresholdRatio: 0.8 }),
    null,
  );

  // Cross-family switch from gemini-2.5-pro (185k stored) to claude-sonnet-4 (105k estimated, stale wireRatio 1.5):
  // does NOT falsely recommend rollover, and exposes diagnostics when requested.
  assert.equal(
    evaluateDirectPhaseRolloverRecommendation(baseSession, messages, {
      estimatedTokens: 105_000,
      wireRatio: 1.5,
      thresholdRatio: 0.8,
    }),
    null,
  );
  const diag = evaluateDirectPhaseRolloverRecommendation(baseSession, messages, {
    estimatedTokens: 105_000,
    wireRatio: 1.5,
    thresholdRatio: 0.8,
    includeDiagnostics: true,
  });
  assert.equal(diag?.recommended, false);
  assert.equal(diag?.compaction?.crossModelFamily, true);
  assert.equal(diag?.compaction?.effectiveWireRatio, 1.0);
  assert.equal(diag?.compaction?.effectiveTokens, 105_000);

  // Suspended thrash state suppresses rollover pressure until re-arm growth threshold is reached.
  assert.equal(
    evaluateDirectPhaseRolloverRecommendation(baseSession, messages, {
      estimatedTokens: 170_000,
      contextWindow: 200_000,
      thresholdRatio: 0.8,
      thrashPhase: 'suspended',
      thrashSuspendedAtTokens: 165_000,
    }),
    null,
  );

  // Once over compaction threshold (armed), recommends rollover with reason compaction_pressure.
  const overCompact = evaluateDirectPhaseRolloverRecommendation(baseSession, messages, {
    estimatedTokens: 188_000,
    contextWindow: 200_000,
    thresholdRatio: 0.8,
    thrashPhase: 'suspended',
    thrashSuspendedAtTokens: 165_000,
  });
  assert.equal(overCompact?.recommended, true);
  assert.equal(overCompact?.reason, 'compaction_pressure');
  assert.equal(overCompact?.overCompaction, true);
  assert.equal(overCompact?.compaction?.shouldCompact, true);

  // Journal size trigger still preserves canonical journal_size reason alongside compaction diagnostics.
  const overJournal = evaluateDirectPhaseRolloverRecommendation(
    { ...baseSession, journalBytes: JOURNAL_WARNING_BYTES },
    messages,
    { estimatedTokens: 105_000, wireRatio: 1.5, thresholdRatio: 0.8 },
  );
  assert.equal(overJournal?.recommended, true);
  assert.equal(overJournal?.reason, 'journal_size');
  assert.equal(overJournal?.overJournal, true);
  assert.equal(overJournal?.compaction?.crossModelFamily, true);
});

test('evaluateCoordinatorCompactionRecommendation supports super-master and coordinator sessions', () => {
  const smSession = {
    sessionId: 's_sm_1',
    kind: 'direct',
    isSuperMaster: true,
    preferredModel: 'claude-opus-4.6',
  };
  const messages = [
    {
      role: 'assistant',
      effectiveModel: 'gemini-2.5-pro',
      turnTelemetry: { tokenUsage: { inputTokens: 190_000, contextLimit: 200_000 } },
    },
  ];

  // Cross-family switch with lower fresh estimate suppresses false compaction recommendation.
  assert.equal(
    evaluateCoordinatorCompactionRecommendation(smSession, messages, {
      estimatedTokens: 115_000,
      wireRatio: 1.4,
      thresholdRatio: 0.8,
    }),
    null,
  );

  // High fresh estimate recommends compaction_pressure.
  const triggered = evaluateCoordinatorCompactionRecommendation(smSession, messages, {
    estimatedTokens: 175_000,
    wireRatio: 0.6,
    thresholdRatio: 0.8,
  });
  assert.equal(triggered?.recommended, true);
  assert.equal(triggered?.reason, 'compaction_pressure');
  assert.equal(triggered?.compaction?.effectiveWireRatio, 1.0);
  assert.equal(triggered?.compaction?.crossModelFamily, true);
});
