# Missed handoffs (L2, #45)

The [Azure supervisor](https://learn.microsoft.com/en-us/azure/architecture/patterns/scheduler-agent-supervisor)
and [controller](https://kubernetes.io/docs/concepts/architecture/controller/) patterns compare durable intent
with observed state. A [timer](https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-timer)
is a trigger, not proof of delivery. Apply the [triage](2026-12-work-order-lead-triage.md) and
[dispatch](2026-12-12-super-master-fire-and-forget-benchmarks.md) constraints:

- Reuse the minute sweep's existing snapshot. Claim one page of 32 orders per room every 15 minutes
  by session CAS without changing activity timestamps. This bounds additional work, not the original
  sweep's historical query. Large rooms need multiple intervals. No model or browser polling.
- Require a matching isolated terminal reply, expired preparation lease and unchanged run before using
  the existing no-verdict path. Neither silence nor a healthy long-running turn is an exit.
- A hidden handback source plus a matching completed or retired turn is not a disposition.
  Append, continuation, verification and human intervention change the ledger; never infer progress
  from generated prose. Ignore missing provenance, live or pending turns and revoked access.
  Reserve a generation before dispatch; retries of that reservation reuse the same queue key.
  Limit new generations to three per order, at least 30 minutes after delivery. Leave exhaustion
  unresolved, without generating an approval. A missing or evicted settlement record fails closed.

Run `node --test --test-name-pattern=quarter-hour api/test/super-master-verifier.test.js`.
The tests exercise the real queue with a controlled clock and simulated PubSub, not live hosts.
DeliveryPlan (#31), priority follow-up receipts and cross-source deduplication require their production
interfaces. They are not part of this first slice. #38 owns atomic queue settlement and triage lease fixes.
