# Runner activity lease and timeout recovery

verified_at: 2026-12-12
recheck_trigger: Copilot SDK wait/steer contract changes, or adapter timeout policy changes.
related_assets: `runner.mjs`, `turnLease.mjs`, shared `bridge.mjs`, `turn-lease.test.mjs`.

## Verified references

- [Temporal activity failure detection](https://docs.temporal.io/encyclopedia/detecting-activity-failures): heartbeat failure detection is separate from total execution budgets; heartbeat details support recovery.
- [Amazon SQS timely processing](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/best-practices-processing-messages-timely-manner.html): renew a working consumer's lease without resetting the absolute maximum.
- Installed Copilot SDK 1.0.119-3, `copilot-sdk/session.d.ts` and `types.d.ts`: `sendAndWait(options, timeout)` has an independent millisecond wait (default 60000); `MessageOptions.mode` accepts `immediate`. Public SDK source retrieval was unavailable; the installed authoritative declarations were verified read-only.

## Gap and adopted executable guardrails

The adapter previously killed productive work at 2400s, including through the SDK's own wait, then rewrapped errors and discarded progress at the bridge.

1. SDK/ACP/CLI use one lease controller: 2400s base, 900s renewal on activity within 180s or approval waiting, 5400s absolute cap.
2. Idle timeout stays 600s, suspended only during approval; approvals cannot bypass the absolute cap.
3. SDK receives the absolute cap as its wait parameter. SDK soft steer is one best-effort immediate message at 1800s; `COPILOT_WORKER_SOFT_WRAP_UP_MS=0` disables it.
4. `COPILOT_WORKER_MAX_TURN_TIMEOUT_MS` controls the cap, clamped to at least the base. Constructor options also accept `softWrapUpMs`, `maxTurnTimeoutMs`, `leaseExtendMs`, `activeGraceMs`; invalid timer values fail explicitly.
5. Timeout/cancellation/execution errors retain partial text and external session ID. Shared failure receipts retain the final progress within 1800 UTF-16 units, duration and session ID; timeout metadata accompanies `turn.error`.
6. Mock-clock regressions cover renewal, approval, hard cap, single steer, failure/cancellation and both adapter receipt paths. Release inclusion checks cover the controller.

## Rejected / deferred

- Merely raising the fixed timeout: masks idle hangs and leaves the SDK's shorter wait.
- Unlimited heartbeats or approval extensions: no absolute recovery bound.
- ACP/CLI soft steering: no verified immediate-send seam in these paths; lease/cap and progress recovery have parity. DSH uses its own runner lifecycle, not Copilot timers; shared failure persistence applies to both adapters.
- Frontend changes and automatic task resumption: outside Part 1.
