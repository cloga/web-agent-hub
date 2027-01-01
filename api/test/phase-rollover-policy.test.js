'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateSessionPhaseRolloverRecommendation: evaluate } = require('../src/lib/phaseRolloverPolicy');

const assistant = (extra) => ({ role: 'assistant', status: 'completed', turnTelemetry: { ttftMs: 90_000 }, ...extra });
const heavy = [
  assistant({ turnTelemetry: { ttftMs: 90_000, toolCalls: 6, durationMs: 100_000, latencyBreakdown: { toolWaitMs: 20_000 } } }),
  assistant({ reasoningMeta: { toolCalls: 12, ttftMs: 75_000 } }),
];

for (const [phaseProfile, slowMs, percent, mb, count] of [
  ['stackchan', 15_000, 60, 50, 80],
  ['direct', 45_000, 80, 250, 400],
]) {
  const session = { kind: 'direct', phaseProfile };
  test(`${phaseProfile}: tool loops do not count as slow context starts or displace genuine slow samples`, () => {
    assert.equal(evaluate(session, heavy), null);
    const slow = assistant({ turnTelemetry: { ttftMs: slowMs, toolCalls: 5 } });
    const fast = assistant({ reasoningMeta: { ttftMs: slowMs - 1 } });
    assert.equal(evaluate(session, [slow, ...heavy, fast]), null);
    const rec = evaluate(session, [slow, fast, ...heavy, fast, fast, slow]);
    assert.equal(rec.reason, 'slow_ttft');
    assert.equal(rec.ttftSlowCount, 2);
    assert.equal(rec.ttftWindow, 5);
    assert.equal(rec.maxTtftSec, slowMs / 1000);
    assert.equal(evaluate(session, [slow, fast, fast, fast, fast, slow]), null);
  });

  test(`${phaseProfile}: pressure, journal and message limits remain independent of tool count`, () => {
    for (const [field, limit, reason] of [
      ['storedUsageTokens', percent * 1000, 'compaction_pressure'],
      ['journalBytes', mb * 1024 * 1024, 'journal_size'],
      ['messageCount', count, 'message_count'],
    ]) {
      const at = (n) => evaluate({
        ...session,
        ...(field === 'storedUsageTokens' ? { compactionState: { contextWindow: 100_000, storedUsageTokens: n } } : { [field]: n }),
      }, heavy);
      assert.equal(at(limit - 1), null);
      const rec = at(limit);
      assert.equal(rec.reason, reason);
      assert.equal(rec.ttftWindow, 0);
      assert.equal(rec.ttftSlowCount, 0);
      assert.equal(rec.messageCount, field === 'messageCount' ? count : heavy.length);
      if (rec.overCompaction) assert.equal(rec.compactionPct, percent);
    }
  });
}

test('breakdown counts are per tool; repeated revisions and parallel telemetry sources do not add calls', () => {
  const toolBreakdown = [{ calls: 4 }, { calls: 2 }];
  const toolEvents = Array.from({ length: 6 }, (_, i) => ({ ordinal: i + 1, revision: 1, durationMs: 2 }));
  for (const extra of [{ toolBreakdown }, { reasoningMeta: { toolBreakdown } }, { turnTelemetry: { toolBreakdown, ttftMs: 90_000 } }, { toolEvents }]) {
    assert.equal(evaluate({}, [assistant(extra), assistant(extra)]), null);
  }
  const revisions = toolEvents.slice(0, 3).flatMap((e) => [e, { ...e, revision: 2 }]);
  const light = assistant({ toolEvents: revisions, reasoningMeta: { toolBreakdown: [{ calls: 3 }] } });
  assert.equal(evaluate({}, [light, light]).reason, 'slow_ttft');
});
